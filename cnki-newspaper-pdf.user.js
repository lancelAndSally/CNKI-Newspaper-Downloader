// ==UserScript==
// @name         知网报纸 PDF 合法批量下载助手
// @namespace    https://local.codex/cnki-newspaper-pdf
// @version      1.3.0
// @description  在知网报纸日期页按单日或跨月日期范围批量下载当前会话可合法访问的文章 PDF；不绕过登录、付费、验证码或访问控制。
// @author       Codex
// @license      MIT
// @match        https://navi.cnki.net/knavi/*
// @match        https://kns.cnki.net/*
// @match        https://www.cnki.net/*
// @match        https://bar.cnki.net/*
// @match        https://login.cnki.net/*
// @match        https://verify.cnki.net/*
// @match        https://captcha.cnki.net/*
// @connect      cnki.net
// @connect      *.cnki.net
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        window.onurlchange
// @run-at       document-idle
// ==/UserScript==

(function universalModule(factory) {
  'use strict';

  const api = factory();
  if (typeof window === 'undefined' && typeof module === 'object' && module && module.exports) {
    module.exports = api;
  } else {
    api.init();
  }
})(function createCnkiNewspaperPdfAssistant() {
  'use strict';

  const PDF_EXTENSION = '.pdf';
  const MAX_FILENAME_BYTES = 180;
  const ILLEGAL_FILENAME_CHARS = /[\\/:*?"<>|]/gu;
  const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/gu;
  const BIDI_CONTROL_CHARS = /[\u202a-\u202e\u2066-\u2069]/gu;
  const WINDOWS_RESERVED_BASENAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;
  const APP_ID = 'cnki-newspaper-pdf-assistant';
  const APP_LABEL = '报纸 PDF';
  const NATIVE_FRAME_PREFIX = 'cnki-newspaper-pdf-frame-';
  const NATIVE_MESSAGE_TYPE = 'native-download-event';
  const MAX_PDF_BYTES = 250 * 1024 * 1024;
  const MAX_LIST_PAGES = 50;
  const MAX_RANGE_DAYS = 366;
  const MAX_SELECTED_DATES = 120;
  const MULTI_DAY_WARNING_DATES = 31;
  const LIST_PAGE_SIZE = 20;
  const LIST_REQUEST_INTERVAL_MS = 800;
  const REQUEST_TIMEOUT_MS = 45_000;
  const DOWNLOAD_TIMEOUT_MS = 180_000;
  const NATIVE_HANDOFF_TIMEOUT_MS = 30_000;
  const NATIVE_HANDOFF_SETTLE_MS = 5000;
  const DEFAULT_SETTINGS = Object.freeze({
    intervalMs: 6000,
    retries: 1,
    scanAllPages: true,
    saveAs: false
  });

  const runtime = {
    initialized: false,
    host: null,
    shadow: null,
    items: [],
    context: null,
    scanning: false,
    panelOpen: false,
    scanAbortController: null,
    scanMessage: '',
    banner: null,
    stale: false,
    observer: null,
    renderPending: false,
    blobUrls: new Map(),
    nativeDownloads: new Map(),
    usedNames: new Set(),
    settings: { ...DEFAULT_SETTINGS },
    mode: 'single',
    singleDay: {
      items: [],
      context: null,
      stale: false
    },
    paperContext: null,
    dateCatalog: [],
    dateJobs: [],
    expandedDates: new Set(),
    multiDay: {
      startDate: '',
      endDate: '',
      discovering: false,
      running: false,
      currentDate: '',
      result: null
    },
    queue: {
      running: false,
      paused: false,
      cancelled: false,
      activeRequest: null,
      activeDownload: null,
      currentItemId: '',
      stopReason: '',
      runId: 0,
      contextMode: 'single',
      awaitingVerification: null,
      verificationGate: null
    }
  };

  function isAllowedCnkiUrl(input, baseUrl) {
    try {
      const url = new URL(String(input), baseUrl || 'https://navi.cnki.net/');
      const host = url.hostname.toLowerCase();
      return (
        url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        (!url.port || url.port === '443') &&
        (host === 'cnki.net' || host.endsWith('.cnki.net'))
      );
    } catch (_error) {
      return false;
    }
  }

  function canonicalDownloadKey(input, baseUrl) {
    try {
      const url = new URL(String(input), baseUrl || 'https://navi.cnki.net/');
      url.hash = '';
      return url.href;
    } catch (_error) {
      return '';
    }
  }

  function normalizeEvidenceText(value) {
    return String(value || '')
      .replace(/\s+/gu, ' ')
      .trim();
  }

  function classifyPdfCandidate(candidate) {
    const item = candidate || {};
    const label = normalizeEvidenceText(item.label);

    // A PDF control nested in an article row remains an article even if a
    // distant ancestor happens to contain words such as “整期目录”.
    if (item.inArticleRow) return 'article';

    if (/(?:整期|整本|全报|整份|本期全文|当期全文).{0,8}(?:PDF|下载)|(?:PDF|下载).{0,8}(?:整期|整本|全报|整份)/iu.test(label)) {
      return 'issue';
    }

    if (/(?:第\s*[0-9０-９一二三四五六七八九十百]+\s*版|版面|原版|版式|版图).{0,8}(?:PDF|下载)|(?:PDF|下载).{0,8}(?:版面|原版|版式|版图)/iu.test(label)) {
      return 'layout';
    }

    if (/(?:单篇|文章).{0,8}(?:PDF|下载)|(?:PDF|下载).{0,8}(?:单篇|文章)/iu.test(label)) {
      return 'article';
    }

    return 'unknown';
  }

  function looksLikeAccessBlock(html, finalUrl) {
    const source = String(html || '');
    let finalHost = '';
    let finalPath = '';
    try {
      const parsedFinalUrl = finalUrl ? new URL(String(finalUrl)) : null;
      finalHost = parsedFinalUrl ? parsedFinalUrl.hostname.toLowerCase() : '';
      finalPath = parsedFinalUrl ? parsedFinalUrl.pathname.toLowerCase() : '';
    } catch (_error) {
      finalHost = '';
      finalPath = '';
    }
    const captchaHost = /^(?:verify|captcha)\./u.test(finalHost);
    const loginHost = /^(?:login|passport)\./u.test(finalHost);
    if (captchaHost) return 'captcha';
    if (loginHost) return 'login';
    const pathLooksLikeLogin = /\/(?:login|signin|passport)(?:[./]|$)/u.test(finalPath);
    const pathLooksLikeCaptcha = /\/(?:verify|captcha)(?:[./]|$)/u.test(finalPath);
    if (pathLooksLikeLogin) return 'login';
    if (pathLooksLikeCaptcha) return 'captcha';
    if (!source) return null;

    const normalized = source.replace(/\s+/gu, ' ');
    const titleMatch = source.match(/<title[^>]*>([\s\S]*?)<\/title>/iu);
    const pageTitle = normalizeEvidenceText(
      titleMatch ? titleMatch[1].replace(/<[^>]+>/gu, ' ').replace(/&nbsp;/giu, ' ') : ''
    );
    const hasExplicitPdfControl =
      /(?:id|name|class)\s*=\s*["'][^"']*(?:pdfdown|dlpdf|btn-pdf)[^"']*["']/iu.test(source) ||
      />\s*(?:PDF\s*下载|下载\s*PDF|PDF\s*全文)\s*</iu.test(source);
    const hasStandalonePrompt = (pattern) => {
      const blockPattern = /<(p|div|span|h[1-6]|section|main)\b([^>]*)>([\s\S]{0,600}?)<\/\1>/giu;
      for (const match of source.matchAll(blockPattern)) {
        const attributes = String(match[2] || '');
        if (/\bhidden\b|aria-hidden\s*=\s*["']?true|display\s*:\s*none|visibility\s*:\s*hidden/iu.test(attributes)) continue;
        const text = normalizeEvidenceText(String(match[3] || '').replace(/<[^>]+>/gu, ' '));
        if (text.length <= 160 && pattern.test(text)) return true;
      }
      return false;
    };

    const captchaTitle = /^(?:安全验证|验证码|访问验证|滑块验证)(?:\s*[-_|—·]\s*(?:中国知网|CNKI))?$/iu.test(pageTitle);
    const captchaWidget = /tCaptchaDyMainWrap[\s\S]{0,2500}(?:拖动|拼图|滑块|安全验证|验证码)|(?:拖动|拼图|滑块|安全验证|验证码)[\s\S]{0,2500}tCaptchaDyMainWrap/iu.test(source);
    if (captchaTitle || captchaWidget) {
      return 'captcha';
    }

    const forbiddenText = /(?:没有权限|无权访问|访问被拒绝|禁止访问|权限不足|资源不可用)/iu;
    const standaloneForbidden = /^(?:您)?(?:没有权限访问(?:该资源)?|无权访问(?:该资源)?|访问被拒绝|禁止访问|权限不足|资源不可用)[。.!！]?$/iu;
    if (forbiddenText.test(normalized) && (!hasExplicitPdfControl || hasStandalonePrompt(standaloneForbidden))) {
      return 'forbidden';
    }

    const paymentTitle = /^(?:购买全文|全文购买|立即购买|付费下载|订单支付|支付中心|充值中心|订购中心|余额不足)(?:\s*[-_|—·]\s*(?:中国知网|CNKI))?$/iu.test(pageTitle) ||
      /^(?:中国知网|CNKI)(?:\s*[-_|—·]\s*)?(?:购买全文|付费下载|订单支付|支付中心|充值中心|订购中心)$/iu.test(pageTitle);
    const paymentText = /(?:购买全文|余额不足|请充值|立即购买|付费下载|订单支付|购买后下载)/iu;
    const standalonePayment = /^(?:购买全文|余额不足(?:[，,]?请充值后下载)?|请充值(?:后下载)?|立即购买|付费下载|订单支付|购买后下载)[。.!！]?$/iu;
    if (paymentTitle || (paymentText.test(normalized) && (!hasExplicitPdfControl || hasStandalonePrompt(standalonePayment)))) {
      return 'payment';
    }

    const titleLooksLikeLogin = /^(?:(?:用户|会员)?登录|统一身份认证|身份认证)(?:\s*[-_|—·]\s*(?:中国知网|CNKI))?$/iu.test(pageTitle) ||
      /^(?:中国知网|CNKI)(?:\s*[-_|—·]\s*)?(?:(?:用户|会员)?登录|统一身份认证)$/iu.test(pageTitle);
    const hasLoginForm = /<form[^>]+(?:login|signin)[^>]*>[\s\S]{0,6000}<input[^>]+type\s*=\s*["']password["']/iu.test(source);
    if (titleLooksLikeLogin || hasLoginForm) {
      return 'login';
    }

    const quotaText = /(?:下载次数已达上限|请求过于频繁|操作过于频繁|今日下载量|访问频率过高)/iu;
    const standaloneQuota = /^(?:下载次数已达上限|请求过于频繁|操作过于频繁|今日下载量(?:已达上限)?|访问频率过高)(?:[，,]?请稍后再试)?[。.!！]?$/iu;
    if (quotaText.test(normalized) && (!hasExplicitPdfControl || hasStandalonePrompt(standaloneQuota))) {
      return 'quota';
    }
    return null;
  }

  function toUint8Array(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    return new Uint8Array(0);
  }

  function hasPdfSignature(value) {
    const bytes = toUint8Array(value);
    if (bytes.length < 8) return false;
    const header = String.fromCharCode(...bytes.subarray(0, 8));
    return /^%PDF-[0-9]\.[0-9]/u.test(header);
  }

  function parseRetryAfter(value, nowMs) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return null;

    if (/^[0-9]+$/u.test(text)) {
      const seconds = Number(text);
      return Number.isSafeInteger(seconds) ? seconds * 1000 : null;
    }

    if (!/^[A-Za-z]{3},\s+[0-9]{2}\s+[A-Za-z]{3}\s+[0-9]{4}\s+[0-9]{2}:[0-9]{2}:[0-9]{2}\s+GMT$/u.test(text)) {
      return null;
    }
    const parsed = Date.parse(text);
    if (!Number.isFinite(parsed)) return null;
    const delay = parsed - (Number.isFinite(nowMs) ? nowMs : Date.now());
    return delay >= 0 ? delay : 0;
  }

  function computeRetryDelay(error, attempt, jitterMs) {
    const retryAfter = Number(error && error.retryAfterMs) || 0;
    const safeAttempt = Math.max(1, Math.floor(Number(attempt) || 1));
    const exponential = Math.min(30_000, 1500 * (2 ** (safeAttempt - 1)));
    return Math.max(retryAfter, exponential) + Math.max(0, Math.floor(Number(jitterMs) || 0));
  }

  function utf8Length(value) {
    return new TextEncoder().encode(String(value)).length;
  }

  function truncateUtf8(value, maxBytes) {
    let result = '';
    for (const codePoint of String(value)) {
      if (utf8Length(result + codePoint) > maxBytes) break;
      result += codePoint;
    }
    return result;
  }

  function cleanFilenamePart(value, fallback) {
    let result = String(value == null ? '' : value)
      .replace(CONTROL_CHARS, '')
      .replace(BIDI_CONTROL_CHARS, '')
      .replace(ILLEGAL_FILENAME_CHARS, '_')
      .replace(/\s+/gu, ' ')
      .replace(/_+/gu, '_')
      .replace(/[. ]+$/gu, '')
      .replace(/^[. ]+/gu, '')
      .trim();
    result = result.replace(/\.pdf$/iu, '').replace(/[. ]+$/gu, '');
    if (!result) result = fallback || '未知';
    if (WINDOWS_RESERVED_BASENAME.test(result)) result = `_${result}`;
    return result;
  }

  function buildFilename(metadata) {
    const item = metadata || {};
    const date = cleanFilenamePart(item.date, '未知日期');
    const newspaper = cleanFilenamePart(item.newspaper, '未知报纸');
    const pageNo = cleanFilenamePart(item.pageNo, '');
    const title = cleanFilenamePart(item.title, '无标题');
    let parts;

    if (item.type === 'issue') {
      parts = [date, newspaper, '整期'];
    } else if (item.type === 'layout') {
      parts = [date, newspaper, '版面'];
      if (pageNo && pageNo !== '未知') parts.push(`版${pageNo}`);
      if (title && title !== '无标题') parts.push(title);
    } else {
      parts = [date, newspaper, item.type === 'article' ? '文章' : '未分类'];
      if (pageNo && pageNo !== '未知') parts.push(`版${pageNo}`);
      parts.push(title);
    }

    let base = parts.filter(Boolean).join('_').replace(/_+/gu, '_');
    base = truncateUtf8(base, MAX_FILENAME_BYTES - utf8Length(PDF_EXTENSION));
    base = base.replace(/[. ]+$/gu, '') || 'CNKI_报纸_PDF';
    return `${base}${PDF_EXTENSION}`;
  }

  function allocateUniqueFilename(filename, usedNames) {
    const used = usedNames || new Set();
    const original = String(filename || 'CNKI_报纸_PDF.pdf');
    const extensionMatch = original.match(/\.pdf$/iu);
    const extension = extensionMatch ? original.slice(-4) : PDF_EXTENSION;
    const rawBase = extensionMatch ? original.slice(0, -4) : original;
    const fittedBase = (suffix) => {
      const available = MAX_FILENAME_BYTES - utf8Length(extension) - utf8Length(suffix || '');
      return truncateUtf8(rawBase, available).replace(/[. ]+$/gu, '') || 'CNKI_报纸_PDF';
    };
    let candidate = `${fittedBase('')}${extension}`;
    let suffix = 2;

    while (used.has(candidate.toLocaleLowerCase('en-US'))) {
      const suffixText = ` (${suffix})`;
      candidate = `${fittedBase(suffixText)}${suffixText}${extension}`;
      suffix += 1;
    }
    used.add(candidate.toLocaleLowerCase('en-US'));
    return candidate;
  }

  function stripPathSegments(value) {
    const pieces = String(value || '').split(/[\\/]/u);
    return pieces[pieces.length - 1] || '';
  }

  function cleanLeafFilename(value) {
    let result = stripPathSegments(value)
      .replace(CONTROL_CHARS, '')
      .replace(BIDI_CONTROL_CHARS, '')
      .replace(ILLEGAL_FILENAME_CHARS, '_')
      .replace(/[. ]+$/gu, '')
      .trim();
    if (!result) return '';
    if (WINDOWS_RESERVED_BASENAME.test(result)) result = `_${result}`;
    return truncateUtf8(result, MAX_FILENAME_BYTES);
  }

  function unquoteHeaderValue(value) {
    const text = String(value || '').trim();
    if (text.startsWith('"') && text.endsWith('"')) {
      return text.slice(1, -1).replace(/\\([\\"])/gu, '$1');
    }
    return text;
  }

  function parseContentDispositionFilename(headerValue) {
    const header = String(headerValue || '');
    const starMatch = header.match(/(?:^|;)\s*filename\*\s*=\s*("[^"]*"|[^;]*)/iu);
    if (starMatch) {
      const encoded = unquoteHeaderValue(starMatch[1]);
      const rfc5987 = encoded.match(/^([^']*)'[^']*'(.*)$/u);
      if (rfc5987 && /^(?:utf-8|us-ascii)$/iu.test(rfc5987[1])) {
        try {
          const decoded = decodeURIComponent(rfc5987[2]);
          const cleaned = cleanLeafFilename(decoded);
          if (cleaned) return cleaned;
        } catch (_error) {
          // Fall through to the ordinary filename parameter.
        }
      }
    }

    const plainMatch = header.match(/(?:^|;)\s*filename\s*=\s*("(?:\\.|[^"])*"|[^;]*)/iu);
    if (!plainMatch) return '';
    return cleanLeafFilename(unquoteHeaderValue(plainMatch[1]));
  }

  function resolveAllowedUrl(value, baseUrl) {
    if (!value) return '';
    try {
      const resolved = new URL(String(value), baseUrl || 'https://navi.cnki.net/').href;
      return isAllowedCnkiUrl(resolved) ? resolved : '';
    } catch (_error) {
      return '';
    }
  }

  function stableHash(value) {
    let hash = 2166136261;
    for (const character of String(value || '')) {
      hash ^= character.codePointAt(0);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  function rowDescriptorToItem(descriptor, context) {
    const row = descriptor || {};
    const page = context || {};
    const articleUrl = resolveAllowedUrl(row.articleUrl, page.baseUrl);
    const downloadUrl = resolveAllowedUrl(row.explicitPdfUrl, page.baseUrl);
    const sourceId = normalizeEvidenceText(row.sourceId);
    const title = normalizeEvidenceText(row.title) || '无标题';
    const date = normalizeEvidenceText(page.date);
    const identity = `${date}|${sourceId || canonicalDownloadKey(articleUrl || downloadUrl) || `${title}|${row.pageNo || ''}|${row.author || ''}`}`;

    return {
      id: `cnki-${stableHash(identity)}`,
      sourceId,
      sourceKind: 'article-row',
      type: 'article',
      date,
      newspaper: normalizeEvidenceText(page.newspaper),
      title,
      author: normalizeEvidenceText(row.author),
      pageNo: normalizeEvidenceText(row.pageNo),
      column: normalizeEvidenceText(row.column),
      articleUrl,
      downloadUrl,
      downloadLabel: normalizeEvidenceText(row.explicitPdfLabel),
      selected: row.selected !== false,
      status: downloadUrl ? 'ready' : 'pending',
      message: downloadUrl ? '已发现 PDF 链接' : '下载时解析 PDF 链接',
      progress: 0,
      attempts: 0,
      manualUrl: articleUrl
    };
  }

  function itemIdentityKeys(item, options) {
    const value = item || {};
    const includeDate = Boolean(options && options.includeDate);
    const prefix = includeDate ? `date:${normalizeEvidenceText(value.date)}:` : '';
    const keys = [];
    if (value.sourceId) keys.push(`${prefix}source:${value.sourceId}`);
    if (value.articleUrl) keys.push(`${prefix}article:${canonicalDownloadKey(value.articleUrl)}`);
    if (value.downloadUrl) keys.push(`${prefix}download:${canonicalDownloadKey(value.downloadUrl)}`);
    return keys.filter((key) => !key.endsWith(':'));
  }

  function mergeItemValues(target, incoming) {
    const result = { ...target };
    const preferIncoming = [
      'sourceId',
      'date',
      'newspaper',
      'title',
      'author',
      'pageNo',
      'column',
      'articleUrl',
      'downloadUrl',
      'downloadLabel',
      'manualUrl'
    ];
    for (const field of preferIncoming) {
      if (incoming[field]) result[field] = incoming[field];
    }
    if ((!result.type || result.type === 'unknown') && incoming.type) result.type = incoming.type;
    result.selected = Boolean(target.selected || incoming.selected);
    if (result.downloadUrl) {
      result.status = 'ready';
      result.message = '已发现 PDF 链接';
    }
    return result;
  }

  function mergeItems(items, options) {
    const merged = [];
    const keyToIndex = new Map();

    for (const original of items || []) {
      if (!original) continue;
      const item = { ...original };
      const keys = itemIdentityKeys(item, options);
      let existingIndex = -1;
      for (const key of keys) {
        if (keyToIndex.has(key)) {
          existingIndex = keyToIndex.get(key);
          break;
        }
      }

      if (existingIndex < 0) {
        existingIndex = merged.length;
        merged.push(item);
      } else {
        merged[existingIndex] = mergeItemValues(merged[existingIndex], item);
      }

      for (const key of itemIdentityKeys(merged[existingIndex], options)) keyToIndex.set(key, existingIndex);
    }
    return merged;
  }

  function parseResponseHeaders(rawHeaders) {
    const headers = new Map();
    for (const line of String(rawHeaders || '').split(/\r?\n/u)) {
      const separator = line.indexOf(':');
      if (separator <= 0) continue;
      const name = line.slice(0, separator).trim().toLowerCase();
      const value = line.slice(separator + 1).trim();
      if (!name) continue;
      headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value);
    }
    return headers;
  }

  function decodeResponsePrefix(body, maxBytes) {
    const bytes = toUint8Array(body).subarray(0, maxBytes || 262_144);
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    } catch (_error) {
      return '';
    }
  }

  function responseDecision(kind, options) {
    return {
      ok: false,
      kind,
      stopQueue: false,
      retryable: false,
      retryAfterMs: null,
      ...(options || {})
    };
  }

  function decideResponse(response) {
    const input = response || {};
    const status = Number(input.status || 0);
    const finalUrl = String(input.finalUrl || input.requestUrl || '');
    const headers = parseResponseHeaders(input.responseHeaders);
    const retryAfterMs = parseRetryAfter(headers.get('retry-after'), input.nowMs);

    if (!isAllowedCnkiUrl(finalUrl)) return responseDecision('off_host', { stopQueue: true });
    if (status === 401) return responseDecision('login', { stopQueue: true });
    if (status === 402) return responseDecision('payment', { stopQueue: true });
    if (status === 403) return responseDecision('forbidden', { stopQueue: true });
    if (status === 429) return responseDecision('rate_limit', { retryable: true, retryAfterMs });
    if ([408, 425, 500, 502, 503, 504].includes(status)) {
      return responseDecision('transient', { retryable: true, retryAfterMs });
    }
    if (status === 206) return responseDecision('partial');
    if (status === 204 || status === 404 || status === 410) return responseDecision('missing');
    if (status === 0) return responseDecision('network', { retryable: true });
    if (status < 200 || status >= 300) {
      return responseDecision('http_error', { retryable: status >= 500 });
    }

    const body = toUint8Array(input.body);
    const maximumBytes = Number.isFinite(input.maxBytes) ? input.maxBytes : 250 * 1024 * 1024;
    if (body.byteLength > maximumBytes) return responseDecision('too_large');

    if (hasPdfSignature(body)) {
      return {
        ok: true,
        kind: 'pdf',
        stopQueue: false,
        retryable: false,
        retryAfterMs: null,
        contentType: headers.get('content-type') || '',
        contentDisposition: headers.get('content-disposition') || '',
        byteLength: body.byteLength
      };
    }

    const text = decodeResponsePrefix(body);
    const accessKind = looksLikeAccessBlock(text, finalUrl);
    if (accessKind) {
      return responseDecision(accessKind, {
        stopQueue: ['captcha', 'login', 'payment', 'forbidden', 'quota'].includes(accessKind)
      });
    }
    return responseDecision('invalid_pdf');
  }

  class AssistantError extends Error {
    constructor(code, message, options) {
      super(message || code);
      this.name = 'AssistantError';
      this.code = code;
      this.retryable = Boolean(options && options.retryable);
      this.stopQueue = Boolean(options && options.stopQueue);
      this.retryAfterMs = options && Number.isFinite(options.retryAfterMs) ? options.retryAfterMs : null;
      this.manual = Boolean(options && options.manual);
      this.cause = options && options.cause;
    }
  }

  function parseIsoDate(value) {
    if (typeof value !== 'string') return null;
    const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/u);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) return null;
    return date;
  }

  function normalizeDateRange(startDate, endDate, maxSpanDays) {
    const start = parseIsoDate(startDate);
    const end = parseIsoDate(endDate);
    if (!start || !end || start.getTime() > end.getTime()) {
      throw new AssistantError('invalid_range', '请输入有效的起止日期，且结束日期不能早于开始日期。');
    }
    const spanDays = Math.floor((end.getTime() - start.getTime()) / 86_400_000) + 1;
    const maximum = Number.isFinite(maxSpanDays) ? Math.max(1, Math.floor(maxSpanDays)) : MAX_RANGE_DAYS;
    if (spanDays > maximum) {
      throw new AssistantError('range_too_large', `单次日期范围最多 ${maximum} 天，请缩小范围后重试。`);
    }
    return {
      startDate,
      endDate,
      startMs: start.getTime(),
      endMs: end.getTime(),
      spanDays
    };
  }

  function clampNumber(value, minimum, maximum, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(maximum, Math.max(minimum, number));
  }

  function normalizeSettings(value) {
    const settings = value || {};
    return {
      intervalMs: Math.round(clampNumber(settings.intervalMs, 3000, 60_000, DEFAULT_SETTINGS.intervalMs)),
      retries: Math.round(clampNumber(settings.retries, 0, 3, DEFAULT_SETTINGS.retries)),
      scanAllPages: settings.scanAllPages !== false,
      saveAs: Boolean(settings.saveAs)
    };
  }

  function pageContextMatches(expected, current) {
    return Boolean(
      expected &&
      current &&
      expected.fingerprint &&
      expected.fingerprint === current.fingerprint
    );
  }

  function buildPaperContext(root, pageContext) {
    const context = pageContext || {};
    const rawDetailUrl = context.baseUrl || (root && root.baseURI) || '';
    const detailUrl = canonicalDownloadKey(rawDetailUrl, rawDetailUrl);
    const classid = valueOf(root, '#classid');
    const py = valueOf(root, '#pykm');
    const pname = valueOf(root, '#shareChName') || normalizeEvidenceText(context.newspaper);
    const paperFingerprint = [detailUrl, classid, py, pname].join('|');
    return { detailUrl, classid, py, pname, paperFingerprint };
  }

  function paperContextMatches(expected, current) {
    return Boolean(
      expected &&
      current &&
      expected.paperFingerprint &&
      expected.paperFingerprint === current.paperFingerprint
    );
  }

  function dateDiscoveryRequest(paperContext, pathname, fields) {
    const paper = paperContext || {};
    let base;
    try {
      base = new URL(String(paper.detailUrl || ''));
    } catch (_error) {
      base = null;
    }
    if (
      !base ||
      base.protocol !== 'https:' ||
      base.hostname.toLowerCase() !== 'navi.cnki.net' ||
      !paper.classid ||
      !paper.py
    ) {
      throw new AssistantError('paper_context_invalid', '无法识别当前报纸参数，请刷新报纸详情页后重试。');
    }
    return {
      endpoint: new URL(pathname, base).href,
      body: new URLSearchParams({ classid: paper.classid, py: paper.py, ...(fields || {}) })
    };
  }

  function buildYearGroupRequest(paperContext) {
    return dateDiscoveryRequest(paperContext, '/knavi/newspapers/year/group');
  }

  function buildDateGroupRequest(paperContext, year) {
    const normalizedYear = String(year || '');
    if (!/^\d{4}$/u.test(normalizedYear)) {
      throw new AssistantError('invalid_range', '年份格式无效。');
    }
    return dateDiscoveryRequest(
      paperContext,
      '/knavi/newspapers/data/group',
      { year: normalizedYear }
    );
  }

  function extractAvailableDates(root, sourceYear) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    const descriptors = [];
    for (const link of root.querySelectorAll('a[value]')) {
      if (!link) continue;
      const rawToken = typeof link.getAttribute === 'function' ? link.getAttribute('value') : null;
      if (rawToken === null || String(rawToken).trim() === '') continue;
      if (
        (typeof link.hasAttribute === 'function' && (link.hasAttribute('disabled') || link.hasAttribute('hidden'))) ||
        (typeof link.getAttribute === 'function' && String(link.getAttribute('aria-disabled') || '').toLowerCase() === 'true') ||
        (typeof link.closest === 'function' && link.closest('[hidden], [aria-hidden="true"], .disabled'))
      ) continue;
      const dateText = normalizeEvidenceText(link.textContent);
      const match = dateText.match(/\b(\d{4}-\d{2}-\d{2})\b/u);
      if (!match || !parseIsoDate(match[1])) continue;
      descriptors.push({
        date: match[1],
        dateToken: String(rawToken),
        year: Number(match[1].slice(0, 4)),
        month: match[1].slice(0, 7),
        selected: true,
        sourceYear: Number(sourceYear)
      });
    }
    return descriptors;
  }

  function markupEvidenceText(root) {
    if (!root) return '';
    return normalizeEvidenceText(
      root.textContent ||
      (root.body && root.body.textContent) ||
      (root.documentElement && root.documentElement.textContent) ||
      ''
    );
  }

  function hasExplicitEmptyMarkup(root, textPattern) {
    if (!root) return false;
    if (typeof root.querySelector === 'function') {
      const selectors = [
        '.no-data',
        '.noData',
        '.nodata',
        '.empty-data',
        '.no-result',
        '.noResult',
        '[data-empty="true"]'
      ];
      if (selectors.some((selector) => root.querySelector(selector))) return true;
    }
    return textPattern.test(markupEvidenceText(root));
  }

  function classifyDateTreeMarkup(root, descriptors) {
    if (Array.isArray(descriptors) && descriptors.length) return 'data';
    if (hasExplicitEmptyMarkup(root, /暂无(?:出版)?(?:日期|数据)|没有(?:出版)?(?:日期|数据)|无出版日期/iu)) return 'empty';
    return 'unknown';
  }

  function classifyArticleListMarkup(root, pageItems) {
    if (Array.isArray(pageItems) && pageItems.length) return 'data';
    if (root && typeof root.querySelector === 'function') {
      if (root.querySelector('#pageCount') || root.querySelector('#maxCount')) return 'data';
    }
    if (findArticleTables(root).length) return 'data';
    if (hasExplicitEmptyMarkup(root, /暂无数据|没有检索到|无相关文章|暂无文章/iu)) return 'empty';
    return 'unknown';
  }

  function selectAvailableDates(descriptors, range, maxDates) {
    const dateRange = range || {};
    if (!Number.isFinite(dateRange.startMs) || !Number.isFinite(dateRange.endMs)) {
      throw new AssistantError('invalid_range', '日期范围无效。');
    }
    const byDate = new Map();
    for (const original of descriptors || []) {
      const descriptor = original || {};
      const parsed = parseIsoDate(descriptor.date);
      if (!parsed) continue;
      const timestamp = parsed.getTime();
      if (timestamp < dateRange.startMs || timestamp > dateRange.endMs) continue;
      const token = descriptor.dateToken === null || descriptor.dateToken === undefined
        ? ''
        : String(descriptor.dateToken);
      if (!token.trim()) continue;
      const existing = byDate.get(descriptor.date);
      if (existing && existing.dateToken !== token) {
        throw new AssistantError(
          'date_token_conflict',
          `${descriptor.date} 返回了相互冲突的日期参数，已停止以避免请求错误日期。`
        );
      }
      if (!existing) {
        byDate.set(descriptor.date, {
          ...descriptor,
          dateToken: token,
          year: Number(descriptor.date.slice(0, 4)),
          month: descriptor.date.slice(0, 7),
          selected: true
        });
      }
    }
    const selected = [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
    const maximum = Number.isFinite(maxDates) ? Math.max(1, Math.floor(maxDates)) : MAX_SELECTED_DATES;
    if (selected.length > maximum) {
      throw new AssistantError('too_many_dates', `范围内有 ${selected.length} 个出版日，单次最多选择 ${maximum} 个。`);
    }
    return selected;
  }

  function decideHtmlFormResponse(input) {
    const response = input || {};
    const status = Number(response.status || 0);
    const finalUrl = String(response.finalUrl || response.requestUrl || '');
    const decision = (code, options) => ({
      ok: false,
      code,
      stopQueue: false,
      retryable: false,
      retryAfterMs: null,
      ...(options || {})
    });
    if (
      response.responseType === 'opaqueredirect' ||
      (status >= 300 && status < 400) ||
      !isAllowedCnkiUrl(finalUrl)
    ) return decision('off_host', { stopQueue: true });
    if (status === 401) return decision('login', { stopQueue: true });
    if (status === 402) return decision('payment', { stopQueue: true });
    if (status === 403) return decision('forbidden', { stopQueue: true });
    if (status === 429) {
      return decision('rate_limit', {
        retryable: true,
        retryAfterMs: parseRetryAfter(response.retryAfter, response.nowMs)
      });
    }
    if ([408, 425, 500, 502, 503, 504].includes(status)) {
      return decision('network', {
        retryable: true,
        retryAfterMs: parseRetryAfter(response.retryAfter, response.nowMs)
      });
    }
    if (status < 200 || status >= 300) return decision('network');
    const block = looksLikeAccessBlock(response.html, finalUrl);
    if (block) {
      return decision(block, {
        stopQueue: ['captcha', 'login', 'payment', 'forbidden', 'quota'].includes(block)
      });
    }
    return { ok: true, code: 'html', stopQueue: false, retryable: false, retryAfterMs: null };
  }

  async function fetchCnkiHtmlForm(request, signal) {
    if (!request || !isAllowedCnkiUrl(request.endpoint) || !(request.body instanceof URLSearchParams)) {
      throw new AssistantError('paper_context_invalid', '知网页面请求参数无效。');
    }
    const controller = new AbortController();
    const abortFromParent = () => controller.abort();
    if (signal) signal.addEventListener('abort', abortFromParent, { once: true });
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(request.endpoint, {
        method: 'POST',
        credentials: 'include',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          language: 'CHS',
          uniplatform: 'NZKPT'
        },
        body: request.body.toString(),
        signal: controller.signal
      });
      const html = await response.text();
      const responseDecision = decideHtmlFormResponse({
        status: response.status,
        finalUrl: response.url || request.endpoint,
        requestUrl: request.endpoint,
        responseType: response.type,
        retryAfter: response.headers && response.headers.get('retry-after'),
        html
      });
      if (!responseDecision.ok) {
        const message = ['captcha', 'login', 'payment', 'forbidden', 'quota'].includes(responseDecision.code)
          ? accessMessage(responseDecision.code)
          : (responseDecision.code === 'network'
            ? `日期目录请求失败（HTTP ${response.status || '未知'}）`
            : errorMessage(responseDecision.code));
        throw new AssistantError(responseDecision.code, message, {
          stopQueue: responseDecision.stopQueue,
          retryable: responseDecision.retryable,
          retryAfterMs: responseDecision.retryAfterMs
        });
      }
      return html;
    } catch (error) {
      if (error instanceof AssistantError) throw error;
      if (controller.signal.aborted) {
        if (signal && signal.aborted) throw new AssistantError('cancelled', errorMessage('cancelled'));
        throw new AssistantError('network', '日期目录请求超时', { retryable: true, cause: error });
      }
      throw new AssistantError('network', '日期目录网络请求失败', { retryable: true, cause: error });
    } finally {
      clearTimeout(timeoutId);
      if (signal) signal.removeEventListener('abort', abortFromParent);
    }
  }

  async function discoverAvailableDates(paperContext, range, signal, dependencies) {
    const helpers = dependencies || {};
    const requestHtml = helpers.requestHtml || fetchCnkiHtmlForm;
    const parseHtml = helpers.parseHtml || ((html, endpoint) => parseHtmlDocument(html, endpoint));
    const wait = helpers.sleep || sleep;
    if (!range || !Number.isFinite(range.startMs) || !Number.isFinite(range.endMs)) {
      throw new AssistantError('invalid_range', '日期范围无效。');
    }
    const startYear = new Date(range.startMs).getUTCFullYear();
    const endYear = new Date(range.endMs).getUTCFullYear();
    const descriptors = [];
    for (let year = startYear; year <= endYear; year += 1) {
      if (signal && signal.aborted) throw new AssistantError('cancelled', errorMessage('cancelled'));
      const request = buildDateGroupRequest(paperContext, year);
      const html = await requestHtml(request, signal);
      if (signal && signal.aborted) throw new AssistantError('cancelled', errorMessage('cancelled'));
      const root = parseHtml(html, request.endpoint);
      const yearDates = extractAvailableDates(root, year);
      if (classifyDateTreeMarkup(root, yearDates) === 'unknown') {
        throw new AssistantError(
          'date_tree_unrecognized',
          `知网返回的 ${year} 年出版日期目录结构无法识别，已停止以避免遗漏日期。`
        );
      }
      descriptors.push(...yearDates);
      if (year < endYear) {
        await wait(LIST_REQUEST_INTERVAL_MS);
        if (signal && signal.aborted) throw new AssistantError('cancelled', errorMessage('cancelled'));
      }
    }
    return selectAvailableDates(descriptors, range, MAX_SELECTED_DATES);
  }

  function loadSettings() {
    let saved = {};
    try {
      if (typeof GM_getValue === 'function') saved = GM_getValue(`${APP_ID}:settings`, {}) || {};
    } catch (_error) {
      saved = {};
    }
    runtime.settings = normalizeSettings({ ...DEFAULT_SETTINGS, ...saved });
    return runtime.settings;
  }

  function saveSettings(settings) {
    runtime.settings = normalizeSettings(settings);
    try {
      if (typeof GM_setValue === 'function') GM_setValue(`${APP_ID}:settings`, runtime.settings);
    } catch (error) {
      console.warn(`[${APP_LABEL}] 保存设置失败`, error);
    }
    return runtime.settings;
  }

  function textOf(element) {
    return normalizeEvidenceText(element && element.textContent);
  }

  function valueOf(root, selector) {
    const element = root && root.querySelector ? root.querySelector(selector) : null;
    return normalizeEvidenceText(element && ('value' in element ? element.value : element.getAttribute('value')));
  }

  function elementLooksHidden(element) {
    if (!element) return true;
    let current = element;
    while (current) {
      const getAttribute = typeof current.getAttribute === 'function'
        ? (name) => current.getAttribute(name)
        : () => null;
      if (current.hidden || getAttribute('aria-hidden') === 'true') return true;
      if (current.matches && current.matches('[disabled], [aria-disabled="true"], .disabled, .prohibitLink')) return true;
      const inlineStyle = String(getAttribute('style') || '').toLowerCase();
      if (/display\s*:\s*none|visibility\s*:\s*hidden/u.test(inlineStyle)) return true;
      current = current.parentElement || null;
    }
    return false;
  }

  function visibilitySnapshotIsVisible(snapshot) {
    const value = snapshot || {};
    if (value.nativeVisible === false) return false;

    for (const style of value.styles || []) {
      if (!style) continue;
      if (style.display === 'none') return false;
      if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      if (style.contentVisibility === 'hidden') return false;
      const opacity = Number.parseFloat(style.opacity);
      if (Number.isFinite(opacity) && opacity <= 0.01) return false;
    }

    const rect = value.rect || {};
    const width = Number(rect.width);
    const height = Number(rect.height);
    const left = Number(rect.left);
    const top = Number(rect.top);
    const right = Number.isFinite(Number(rect.right)) ? Number(rect.right) : left + width;
    const bottom = Number.isFinite(Number(rect.bottom)) ? Number(rect.bottom) : top + height;
    if (![width, height, left, top, right, bottom].every(Number.isFinite)) return false;
    if (width <= 0 || height <= 0) return false;

    const viewport = value.viewport || {};
    const viewportWidth = Number.isFinite(Number(viewport.width)) && Number(viewport.width) > 0
      ? Number(viewport.width)
      : Number.POSITIVE_INFINITY;
    const viewportHeight = Number.isFinite(Number(viewport.height)) && Number(viewport.height) > 0
      ? Number(viewport.height)
      : Number.POSITIVE_INFINITY;
    return right > 0 && bottom > 0 && left < viewportWidth && top < viewportHeight;
  }

  function elementIsActuallyVisible(element) {
    if (elementLooksHidden(element)) return false;
    if (!element || typeof getComputedStyle !== 'function') return true;
    try {
      const nativeVisible = typeof element.checkVisibility === 'function'
        ? element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        : true;
      const styles = [];
      let current = element;
      while (current) {
        styles.push(getComputedStyle(current));
        current = current.parentElement || null;
      }
      if (typeof element.getBoundingClientRect !== 'function') {
        return nativeVisible && element.getClientRects().length > 0;
      }
      const viewportRoot = typeof document !== 'undefined' ? document.documentElement : null;
      return visibilitySnapshotIsVisible({
        nativeVisible,
        styles,
        rect: element.getBoundingClientRect(),
        viewport: {
          width: typeof window !== 'undefined' ? window.innerWidth : viewportRoot && viewportRoot.clientWidth,
          height: typeof window !== 'undefined' ? window.innerHeight : viewportRoot && viewportRoot.clientHeight
        }
      });
    } catch (_error) {
      return true;
    }
  }

  function detectVisibleAccessOverlay(root) {
    if (!root || !root.querySelectorAll) return null;
    const selectors = [
      '.tCaptchaDyMainWrap',
      '[class*="captcha" i]',
      '[id*="captcha" i]',
      '.verify-wrap',
      '.login-modal',
      '.paywall'
    ];
    for (const element of root.querySelectorAll(selectors.join(','))) {
      if (!elementIsActuallyVisible(element)) continue;
      const evidence = textOf(element);
      if (/安全验证|验证码|拖动|拼图|滑块/iu.test(evidence) || /captcha/iu.test(`${element.id} ${element.className}`)) {
        return 'captcha';
      }
      if (/购买|付费|充值|余额不足/iu.test(evidence)) return 'payment';
      if (/用户登录|会员登录|请登录/iu.test(evidence)) return 'login';
    }
    return null;
  }

  function getHeaderMap(table) {
    const map = {};
    if (!table || !table.querySelector) return map;
    const headerRow = table.querySelector('thead tr:last-child') || table.querySelector('tr');
    const headers = headerRow ? Array.from(headerRow.children) : [];
    headers.forEach((cell, index) => {
      const label = textOf(cell);
      if (/题名|标题/u.test(label)) map.title = index;
      else if (/作者/u.test(label)) map.author = index;
      else if (/版号|版次/u.test(label)) map.pageNo = index;
      else if (/栏目|版名/u.test(label)) map.column = index;
      else if (/下载/u.test(label)) map.downloadCount = index;
    });
    return map;
  }

  function tableLooksLikeArticleList(table) {
    const map = getHeaderMap(table);
    return Number.isInteger(map.title) && (Number.isInteger(map.pageNo) || Number.isInteger(map.author));
  }

  function findArticleTables(root) {
    if (!root || !root.querySelectorAll) return [];
    const preferred = Array.from(root.querySelectorAll('#articleData table.tableStyle, #rightCatalog table.tableStyle, table.tableStyle'));
    const generic = Array.from(root.querySelectorAll('table')).filter(tableLooksLikeArticleList);
    return Array.from(new Set([...preferred, ...generic])).filter(tableLooksLikeArticleList);
  }

  function candidateLabel(element) {
    if (!element) return '';
    return normalizeEvidenceText([
      element.textContent,
      element.getAttribute && element.getAttribute('title'),
      element.getAttribute && element.getAttribute('aria-label'),
      element.getAttribute && element.getAttribute('name'),
      element.id,
      typeof element.className === 'string' ? element.className : ''
    ].filter(Boolean).join(' '));
  }

  function rawUrlFromElement(element) {
    if (!element || !element.getAttribute) return '';
    const names = ['href', 'data-pdf-url', 'data-download-url', 'data-href', 'data-url'];
    for (const name of names) {
      const value = normalizeEvidenceText(element.getAttribute(name));
      if (value && !/^(?:javascript:|#)/iu.test(value)) return value;
    }
    return '';
  }

  function elementHasPdfEvidence(element, label, rawUrl) {
    const evidence = `${label || ''} ${rawUrl || ''}`;
    if (/CAJ/u.test(evidence) && !/PDF/iu.test(evidence)) return false;
    return (
      /PDF/iu.test(evidence) ||
      /(?:整期|整本|全报|整份|版面|原版|版式).{0,8}(?:下载|全文)/iu.test(evidence) ||
      /\.pdf(?:[?#]|$)/iu.test(rawUrl || '') ||
      /(?:^|[-_])(pdfDown|dlpdf|pdf)(?:$|[-_])/iu.test(`${element && element.id || ''} ${element && element.className || ''} ${element && element.getAttribute && element.getAttribute('name') || ''}`)
    );
  }

  function descriptorFromArticleRow(row, headerMap, baseUrl) {
    const cells = row ? Array.from(row.children) : [];
    const titleCell = cells[headerMap.title] || row.querySelector('td.name') || null;
    const titleLink = titleCell && (
      titleCell.querySelector('a[href*="/kcms" i], a[href*="/article/" i], a[href]')
    );
    const sourceMarker = titleCell && titleCell.querySelector('b[name="encrypt"][id], [data-filename], [data-id]');
    const authorCell = Number.isInteger(headerMap.author) ? cells[headerMap.author] : row.querySelector('td.author');
    const pageCell = Number.isInteger(headerMap.pageNo) ? cells[headerMap.pageNo] : row.querySelector('td.publisherCode');
    const columnCell = Number.isInteger(headerMap.column) ? cells[headerMap.column] : row.querySelector('td.column');
    const pdfElement = Array.from(row.querySelectorAll('a[href], [data-pdf-url], [data-download-url]')).find((element) => {
      const label = candidateLabel(element);
      const rawUrl = rawUrlFromElement(element);
      return !elementLooksHidden(element) && elementHasPdfEvidence(element, label, rawUrl);
    });
    const rawArticleUrl = titleLink && titleLink.getAttribute('href');

    return {
      sourceId: normalizeEvidenceText(
        sourceMarker && (sourceMarker.id || sourceMarker.getAttribute('data-filename') || sourceMarker.getAttribute('data-id'))
      ),
      title: normalizeEvidenceText(titleLink ? titleLink.textContent : titleCell && titleCell.textContent)
        .replace(/\s*(?:免费|已订购|可下载)\s*$/u, ''),
      articleUrl: resolveAllowedUrl(rawArticleUrl, baseUrl),
      author: textOf(authorCell),
      pageNo: textOf(pageCell),
      column: textOf(columnCell),
      explicitPdfUrl: pdfElement ? resolveAllowedUrl(rawUrlFromElement(pdfElement), baseUrl) : '',
      explicitPdfLabel: pdfElement ? candidateLabel(pdfElement) : ''
    };
  }

  function extractArticleItems(root, context) {
    const items = [];
    const baseUrl = context.baseUrl || (root && root.baseURI) || 'https://navi.cnki.net/';
    for (const table of findArticleTables(root)) {
      const headerMap = getHeaderMap(table);
      for (const row of table.querySelectorAll('tbody tr')) {
        const descriptor = descriptorFromArticleRow(row, headerMap, baseUrl);
        if (!descriptor.articleUrl && !descriptor.explicitPdfUrl) continue;
        const item = rowDescriptorToItem(descriptor, { ...context, baseUrl });
        if (!item.articleUrl && !item.downloadUrl) {
          item.selected = false;
          item.status = 'manual';
          item.message = '未找到可跟随的普通链接';
        }
        items.push(item);
      }
    }
    return items;
  }

  function directCandidateToItem(descriptor, context) {
    const rawUrl = descriptor.rawUrl || '';
    const allowedUrl = resolveAllowedUrl(rawUrl, context.baseUrl);
    const articleUrl = resolveAllowedUrl(descriptor.articleUrl, context.baseUrl);
    const type = descriptor.inArticleRow
      ? 'article'
      : (descriptor.type || classifyPdfCandidate(descriptor));
    const title = normalizeEvidenceText(descriptor.title || descriptor.label || context.documentTitle || 'PDF');
    const identity = canonicalDownloadKey(allowedUrl || rawUrl) || `${type}|${title}|${descriptor.pageNo || ''}`;
    return {
      id: `cnki-${stableHash(identity)}`,
      sourceId: normalizeEvidenceText(descriptor.sourceId),
      sourceKind: 'explicit-pdf',
      type,
      date: normalizeEvidenceText(context.date),
      newspaper: normalizeEvidenceText(context.newspaper),
      title,
      author: normalizeEvidenceText(descriptor.author),
      pageNo: normalizeEvidenceText(descriptor.pageNo),
      column: normalizeEvidenceText(descriptor.column),
      articleUrl,
      downloadUrl: allowedUrl,
      downloadLabel: normalizeEvidenceText(descriptor.label),
      selected: Boolean(allowedUrl),
      status: allowedUrl ? 'ready' : 'manual',
      message: allowedUrl ? '页面明确提供 PDF 链接' : '链接不是可自动访问的 CNKI HTTPS 地址',
      progress: 0,
      attempts: 0,
      manualUrl: articleUrl
    };
  }

  function extractDirectPdfItems(root, context) {
    if (!root || !root.querySelectorAll) return [];
    const items = [];
    const seenElements = new Set();
    const selector = [
      'a[href]',
      '[data-pdf-url]',
      '[data-download-url]',
      '[id*="pdf" i]',
      '[name*="pdf" i]',
      '[class*="pdf" i]'
    ].join(',');

    const isLiveDocument = typeof document !== 'undefined' && root === document;
    for (const element of root.querySelectorAll(selector)) {
      if (seenElements.has(element) || elementLooksHidden(element)) continue;
      if (isLiveDocument && !elementIsActuallyVisible(element)) continue;
      seenElements.add(element);
      const label = candidateLabel(element);
      const rawUrl = rawUrlFromElement(element);
      if (!elementHasPdfEvidence(element, label, rawUrl)) continue;

      const row = element.closest && element.closest('tr');
      const table = row && row.closest('table');
      const inArticleRow = Boolean(table && tableLooksLikeArticleList(table));
      let rowDescriptor = {};
      if (inArticleRow) rowDescriptor = descriptorFromArticleRow(row, getHeaderMap(table), context.baseUrl);
      let type = classifyPdfCandidate({ label, inArticleRow, pageNo: rowDescriptor.pageNo });
      if (type === 'unknown' && context.pageKind === 'article') type = 'article';

      items.push(directCandidateToItem({
        rawUrl,
        label,
        type,
        inArticleRow,
        sourceId: rowDescriptor.sourceId,
        articleUrl: rowDescriptor.articleUrl,
        title: rowDescriptor.title || (context.pageKind === 'article' ? context.documentTitle : label),
        author: rowDescriptor.author,
        pageNo: rowDescriptor.pageNo,
        column: rowDescriptor.column
      }, context));
    }
    return items;
  }

  function firstDateText(root, selectors) {
    for (const selector of selectors) {
      const element = root.querySelector(selector);
      if (!element) continue;
      const match = textOf(element).match(/\b(20[0-9]{2}-[01][0-9]-[0-3][0-9])\b/u);
      if (match) return match[1];
    }
    return '';
  }

  function detectPageContext(root) {
    const locationUrl = typeof location !== 'undefined' ? location.href : (root && root.baseURI) || '';
    const url = new URL(locationUrl || 'https://navi.cnki.net/');
    const articleTables = findArticleTables(root);
    const hasDateNavigation = Boolean(
      (root.querySelector('#yearlist') && root.querySelector('.jcDate, #jcDate')) ||
      (root.querySelector('#classid') && root.querySelector('#pykm'))
    );
    let pageKind = 'unknown';
    if (url.hostname === 'navi.cnki.net' && /\/knavi\/newspapers\/index/u.test(url.pathname)) pageKind = 'index';
    else if (url.hostname === 'navi.cnki.net' && (articleTables.length || hasDateNavigation)) pageKind = 'date';
    else if (url.hostname.endsWith('.cnki.net') && /\/(?:kcms2?|KCMS)\/(?:article\/abstract|detail)/iu.test(url.pathname)) pageKind = 'article';

    const selectedDateElement = root.querySelector('.jcDate li.select .active a, #jcDate li.select dd.active a, .jcDate dd.active a');
    const date = normalizeEvidenceText(selectedDateElement && selectedDateElement.textContent) || firstDateText(root, [
      '.date-list',
      '#rightCatalog .date-list',
      '#articleData .date',
      'meta[name="date"]'
    ]);
    const newspaper = valueOf(root, '#shareChName') || normalizeEvidenceText(
      root.querySelector('h3') && root.querySelector('h3').textContent
    ) || (pageKind === 'date' ? normalizeEvidenceText(root.title || '') : '');
    const dateToken = normalizeEvidenceText(selectedDateElement && selectedDateElement.getAttribute('value'));
    const fingerprint = [url.href, newspaper, date, dateToken].join('|');

    return {
      pageKind,
      baseUrl: url.href,
      documentTitle: normalizeEvidenceText(root.title || ''),
      newspaper,
      date,
      dateToken,
      fingerprint,
      articleTableCount: articleTables.length
    };
  }

  function getDatePaginationRequest(root, context) {
    if (!root || context.pageKind !== 'date') return null;
    const classid = valueOf(root, '#classid');
    const py = valueOf(root, '#pykm');
    const pname = valueOf(root, '#shareChName') || context.newspaper;
    const maxCount = Number.parseInt(valueOf(root, '#maxCount'), 10);
    const explicitPageCount = Number.parseInt(valueOf(root, '#pageCount'), 10);
    const pageCount = Number.isFinite(explicitPageCount) && explicitPageCount > 0
      ? explicitPageCount
      : (Number.isFinite(maxCount) && maxCount > 0 ? Math.ceil(maxCount / LIST_PAGE_SIZE) : 1);
    if (!classid || !py || !context.dateToken) return null;
    return {
      endpoint: new URL('/knavi/newspapers/date/articles', context.baseUrl).href,
      classid,
      py,
      pname,
      dateToken: context.dateToken,
      pageCount
    };
  }

  function buildDateArticlesRequest(paperContext, dateDescriptor, pageIndex, pageSize) {
    const paper = paperContext || {};
    const descriptor = dateDescriptor || {};
    if (!parseIsoDate(descriptor.date) || descriptor.dateToken === null || descriptor.dateToken === undefined || !String(descriptor.dateToken).trim()) {
      throw new AssistantError('date_token_missing', '该出版日缺少知网页面提供的日期参数，无法自动读取。');
    }
    if (!paper.pname) {
      throw new AssistantError('paper_context_invalid', '无法识别报纸名称，请刷新报纸详情页后重试。');
    }
    const normalizedPage = Math.max(1, Math.floor(Number(pageIndex) || 1));
    const normalizedSize = Math.max(1, Math.floor(Number(pageSize) || LIST_PAGE_SIZE));
    const request = dateDiscoveryRequest(
      paper,
      '/knavi/newspapers/date/articles',
      {
        pageIndex: String(normalizedPage),
        pageSize: String(normalizedSize),
        date: String(descriptor.dateToken),
        pname: paper.pname
      }
    );
    return {
      ...request,
      classid: paper.classid,
      py: paper.py,
      pname: paper.pname,
      date: descriptor.date,
      dateToken: String(descriptor.dateToken),
      pageIndex: normalizedPage,
      pageSize: normalizedSize
    };
  }

  function readDatePageCount(root) {
    const explicit = Number.parseInt(valueOf(root, '#pageCount'), 10);
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
    const maxCount = Number.parseInt(valueOf(root, '#maxCount'), 10);
    return Number.isFinite(maxCount) && maxCount > 0 ? Math.ceil(maxCount / LIST_PAGE_SIZE) : 1;
  }

  async function scanDateArticles(paperContext, dateDescriptor, signal, dependencies) {
    const helpers = dependencies || {};
    const requestHtml = helpers.requestHtml || fetchCnkiHtmlForm;
    const parseHtml = helpers.parseHtml || ((html, endpoint) => parseHtmlDocument(html, endpoint));
    const extractItems = helpers.extractItems || ((root, context) => [
      ...extractArticleItems(root, context),
      ...extractDirectPdfItems(root, context)
    ]);
    const wait = helpers.sleep || sleep;
    const items = [];
    const context = {
      pageKind: 'date',
      baseUrl: paperContext.detailUrl,
      documentTitle: paperContext.pname,
      newspaper: paperContext.pname,
      date: dateDescriptor.date,
      dateToken: dateDescriptor.dateToken,
      fingerprint: ''
    };

    const readPage = async (pageIndex) => {
      if (signal && signal.aborted) throw new AssistantError('cancelled', errorMessage('cancelled'));
      const request = buildDateArticlesRequest(paperContext, dateDescriptor, pageIndex, LIST_PAGE_SIZE);
      const html = await requestHtml(request, signal);
      if (signal && signal.aborted) throw new AssistantError('cancelled', errorMessage('cancelled'));
      const root = parseHtml(html, request.endpoint);
      const pageItems = extractItems(root, { ...context, baseUrl: request.endpoint });
      if (classifyArticleListMarkup(root, pageItems) === 'unknown') {
        throw new AssistantError(
          'article_list_unrecognized',
          `知网返回的 ${dateDescriptor.date} 第 ${pageIndex} 页文章列表结构无法识别，未将其当作空列表。`
        );
      }
      items.push(...pageItems);
      return root;
    };

    const firstRoot = await readPage(1);
    const pageCount = readDatePageCount(firstRoot);
    const pagesToRead = Math.min(pageCount, MAX_LIST_PAGES);
    for (let pageIndex = 2; pageIndex <= pagesToRead; pageIndex += 1) {
      await wait(LIST_REQUEST_INTERVAL_MS);
      if (signal && signal.aborted) throw new AssistantError('cancelled', errorMessage('cancelled'));
      await readPage(pageIndex);
    }
    return {
      items: mergeItems(items, { includeDate: true }),
      pageCount,
      pagesRead: pagesToRead,
      cappedPageCount: pageCount > MAX_LIST_PAGES ? pageCount : 0
    };
  }

  function sleep(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, milliseconds || 0)));
  }

  function revokeManualBlobs() {
    for (const url of runtime.blobUrls.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch (_error) {
        // Ignore an already-revoked temporary URL.
      }
    }
    runtime.blobUrls.clear();
  }

  function accessMessage(kind) {
    const messages = {
      captcha: '检测到知网安全验证。队列已停止；请手动完成验证后重新扫描。脚本不会处理验证码。',
      login: '检测到登录页面。请在知网正常登录并确认访问权限后重新扫描。',
      payment: '检测到购买、充值或付费页面。当前项目不会继续，脚本不会绕过付费。',
      forbidden: '知网拒绝了当前访问。请检查账号或机构权限，不会继续重试。',
      quota: '检测到下载量或访问频率限制。队列已停止，请按知网提示稍后再试。'
    };
    return messages[kind] || '知网阻止了当前请求，队列已停止。';
  }

  function errorMessage(code, fallback) {
    const messages = {
      no_page: '请先进入某一报纸的“日期浏览”页面并选中具体日期。',
      no_items: '没有识别到文章或明确的 PDF 链接。页面结构可能已变化，请参照项目 README 的“页面改版兼容方案”。',
      stale: '页面中的报纸或日期已变化。为避免下载旧链接，请重新扫描。',
      no_pdf_link: '详情页没有出现可跟随的“PDF 下载”链接，可能无 PDF 或当前账号无权访问。',
      opaque_control: '详情页只有脚本按钮而没有普通 PDF 链接，请在知网页面手动操作。',
      off_host: '下载跳转到了非 CNKI 域名，已停止自动访问；请手动核对链接。',
      invalid_pdf: '服务器返回的不是有效 PDF（可能是提示页、预览页或格式不支持）。',
      too_large: '文件超过 250 MiB 内存安全上限，请使用知网原始下载按钮。',
      partial: '只收到部分文件，未保存。',
      missing: '文件不存在或下载链接已失效。',
      network: '网络请求失败。',
      transient: '知网服务暂时不可用。',
      rate_limit: '请求频率受限，将按服务器提示限速。',
      cancelled: '任务已取消。',
      source_invalid: '知网拒绝了下载来源。请刷新当前报纸日期页后重新扫描；脚本不会绕过来源校验。',
      native_failed: '知网官方下载入口返回了错误页面。请检查当前登录、机构权限或知网页面提示。',
      native_handoff_failed: '浏览器未能接管知网官方下载，请刷新日期页后重试。',
      save_unavailable: 'Tampermonkey 无法自动保存；请点击本行的“保存已验证文件”。',
      save_failed: '浏览器未能保存 PDF。请检查 Tampermonkey 下载权限和 .pdf 扩展名白名单。'
    };
    return messages[code] || fallback || code || '未知错误';
  }

  function setBanner(kind, message) {
    runtime.banner = message ? { kind: kind || 'info', message } : null;
    scheduleRender();
  }

  function updateScanProgress(message) {
    runtime.scanMessage = message || '';
    scheduleRender();
  }

  async function fetchDateListPage(request, pageIndex, signal) {
    const body = new URLSearchParams({
      classid: request.classid,
      py: request.py,
      pageIndex: String(pageIndex),
      pageSize: String(LIST_PAGE_SIZE),
      date: request.dateToken,
      pname: request.pname
    });
    const controller = new AbortController();
    const abortFromParent = () => controller.abort();
    if (signal) signal.addEventListener('abort', abortFromParent, { once: true });
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(request.endpoint, {
        method: 'POST',
        credentials: 'include',
        redirect: 'follow',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          language: 'CHS',
          uniplatform: 'NZKPT'
        },
        body: body.toString(),
        signal: controller.signal
      });
      const html = await response.text();
      if (!isAllowedCnkiUrl(response.url || request.endpoint)) {
        throw new AssistantError('off_host', errorMessage('off_host'));
      }
      const block = looksLikeAccessBlock(html, response.url);
      if (block) throw new AssistantError(block, accessMessage(block), { stopQueue: true });
      if (response.status === 401) throw new AssistantError('login', accessMessage('login'), { stopQueue: true });
      if (response.status === 402) throw new AssistantError('payment', accessMessage('payment'), { stopQueue: true });
      if (response.status === 403) throw new AssistantError('forbidden', accessMessage('forbidden'), { stopQueue: true });
      if (response.status === 429) throw new AssistantError('rate_limit', errorMessage('rate_limit'), { retryable: true });
      if (!response.ok) throw new AssistantError('network', `日期列表请求失败（HTTP ${response.status}）`, { retryable: response.status >= 500 });
      return html;
    } catch (error) {
      if (error instanceof AssistantError) throw error;
      if (controller.signal.aborted) {
        if (signal && signal.aborted) throw new AssistantError('cancelled', errorMessage('cancelled'));
        throw new AssistantError('network', '日期列表请求超时', { retryable: true, cause: error });
      }
      throw new AssistantError('network', '日期列表网络请求失败', { retryable: true, cause: error });
    } finally {
      clearTimeout(timeoutId);
      if (signal) signal.removeEventListener('abort', abortFromParent);
    }
  }

  function parseHtmlDocument(html, baseUrl) {
    const parser = new DOMParser();
    const documentNode = parser.parseFromString(String(html || ''), 'text/html');
    const base = documentNode.createElement('base');
    base.href = baseUrl;
    documentNode.head.prepend(base);
    return documentNode;
  }

  async function scanSelectedDate() {
    if (runtime.scanning || runtime.queue.running) return;
    const overlay = detectVisibleAccessOverlay(document);
    if (overlay) {
      setBanner('error', accessMessage(overlay));
      return;
    }

    const context = detectPageContext(document);
    if (!['date', 'article'].includes(context.pageKind)) {
      setBanner('warning', errorMessage('no_page'));
      runtime.items = [];
      runtime.context = context;
      scheduleRender();
      return;
    }

    runtime.scanning = true;
    runtime.stale = false;
    runtime.scanAbortController = new AbortController();
    cleanupAllNativeDownloads();
    revokeManualBlobs();
    runtime.usedNames.clear();
    runtime.items = [];
    runtime.context = context;
    setBanner('info', '正在扫描当前页面，只跟随页面已经提供的普通链接。');
    updateScanProgress('读取当前页面…');

    try {
      let items = [
        ...extractArticleItems(document, context),
        ...extractDirectPdfItems(document, context)
      ];
      let usedCompatibilityFallback = false;
      let cappedPageCount = 0;
      const pagination = getDatePaginationRequest(document, context);

      if (runtime.settings.scanAllPages && pagination && pagination.pageCount > 1) {
        const pagesToRead = Math.min(pagination.pageCount, MAX_LIST_PAGES);
        for (let page = 1; page <= pagesToRead; page += 1) {
          if (runtime.scanAbortController.signal.aborted) throw new AssistantError('cancelled', errorMessage('cancelled'));
          if (!pageContextMatches(context, detectPageContext(document))) {
            throw new AssistantError('stale', errorMessage('stale'), { stopQueue: true });
          }
          updateScanProgress(`读取本日列表 ${page}/${pagesToRead}…`);
          const html = await fetchDateListPage(pagination, page, runtime.scanAbortController.signal);
          const parsed = parseHtmlDocument(html, pagination.endpoint);
          items.push(...extractArticleItems(parsed, context));
          items.push(...extractDirectPdfItems(parsed, context));
          if (page < pagesToRead) await sleep(LIST_REQUEST_INTERVAL_MS);
        }
        if (pagination.pageCount > MAX_LIST_PAGES) cappedPageCount = pagination.pageCount;
      } else if (context.pageKind === 'date' && runtime.settings.scanAllPages) {
        usedCompatibilityFallback = !pagination;
      }

      if (!pageContextMatches(context, detectPageContext(document))) {
        runtime.stale = true;
        throw new AssistantError('stale', errorMessage('stale'), { stopQueue: true });
      }
      runtime.items = mergeItems(items).filter((item) => item.articleUrl || item.downloadUrl || item.manualUrl);
      runtime.context = context;
      if (!runtime.items.length) throw new AssistantError('no_items', errorMessage('no_items'));

      const articleCount = runtime.items.filter((item) => item.type === 'article').length;
      const issueCount = runtime.items.filter((item) => item.type === 'issue').length;
      const layoutCount = runtime.items.filter((item) => item.type === 'layout').length;
      const modeMessage = cappedPageCount
        ? `本日共有 ${cappedPageCount} 页，为避免过量请求仅读取前 ${MAX_LIST_PAGES} 页。`
        : (usedCompatibilityFallback
          ? '当前页面缺少可复用的分页参数，仅扫描已渲染的表格页。'
          : '扫描完成。');
      setBanner(
        (usedCompatibilityFallback || cappedPageCount) ? 'warning' : 'success',
        `${modeMessage} 文章 ${articleCount}，整期 ${issueCount}，版面 ${layoutCount}。下载时会逐条核对官方入口，直链 PDF 会另行校验文件头。`
      );
    } catch (error) {
      const assistantError = error instanceof AssistantError
        ? error
        : new AssistantError('network', errorMessage('network'), { cause: error });
      if (assistantError.code !== 'cancelled') setBanner('error', assistantError.message || errorMessage(assistantError.code));
      else setBanner('warning', errorMessage('cancelled'));
      if (assistantError.code === 'no_items') runtime.items = [];
    } finally {
      runtime.scanning = false;
      runtime.scanAbortController = null;
      updateScanProgress('');
      scheduleRender();
    }
  }

  function cancelScan() {
    if (runtime.scanAbortController) runtime.scanAbortController.abort();
  }

  function gmRequest(options) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        reject(new AssistantError('network', 'Tampermonkey 未提供 GM_xmlhttpRequest。'));
        return;
      }
      let settled = false;
      let requestHandle = null;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineId);
        if (runtime.queue.activeRequest === activeRequest) runtime.queue.activeRequest = null;
        callback(value);
      };
      const activeRequest = {
        abort() {
          try {
            if (requestHandle && typeof requestHandle.abort === 'function') requestHandle.abort();
          } finally {
            finish(reject, new AssistantError('cancelled', errorMessage('cancelled')));
          }
        }
      };
      const deadlineId = setTimeout(() => {
        try {
          if (requestHandle && typeof requestHandle.abort === 'function') requestHandle.abort();
        } catch (_error) {
          // Ignore abort errors; the timeout outcome is authoritative.
        }
        finish(reject, new AssistantError('network', '请求超时', { retryable: true }));
      }, options.deadlineMs || REQUEST_TIMEOUT_MS);

      try {
        requestHandle = GM_xmlhttpRequest({
          method: options.method || 'GET',
          url: options.url,
          responseType: options.responseType || 'text',
          timeout: options.timeoutMs || REQUEST_TIMEOUT_MS,
          anonymous: false,
          onprogress: (progress) => {
            if (typeof options.onprogress === 'function') options.onprogress(progress, requestHandle);
          },
          onload: (response) => finish(resolve, response),
          onerror: (detail) => finish(reject, new AssistantError('network', '网络请求失败', { retryable: true, cause: detail })),
          ontimeout: () => finish(reject, new AssistantError('network', '请求超时', { retryable: true })),
          onabort: () => finish(reject, new AssistantError('cancelled', errorMessage('cancelled')))
        });
        if (!settled) runtime.queue.activeRequest = activeRequest;
      } catch (error) {
        finish(reject, new AssistantError('network', '无法发起下载请求', { retryable: false, cause: error }));
      }
    });
  }

  function responseHeadersToTextBody(response) {
    if (typeof response.responseText === 'string') return response.responseText;
    if (typeof response.response === 'string') return response.response;
    return '';
  }

  async function responseBodyToArrayBuffer(response, maximumBytes) {
    const value = response && response.response;
    const limit = Number.isFinite(maximumBytes) ? maximumBytes : MAX_PDF_BYTES;
    let body;

    if (value instanceof ArrayBuffer) {
      body = value;
    } else if (ArrayBuffer.isView(value)) {
      body = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    } else if (value && typeof value.arrayBuffer === 'function') {
      if (Number.isFinite(value.size) && value.size > limit) {
        throw new AssistantError('too_large', errorMessage('too_large'), { manual: true });
      }
      body = await value.arrayBuffer();
    } else {
      body = new ArrayBuffer(0);
    }

    if (body.byteLength > limit) {
      throw new AssistantError('too_large', errorMessage('too_large'), { manual: true });
    }
    return body;
  }

  function responseErrorFromDecision(decision, fallback) {
    const code = decision.kind || 'network';
    return new AssistantError(
      code,
      ['captcha', 'login', 'payment', 'forbidden', 'quota'].includes(code)
        ? accessMessage(code)
        : errorMessage(code, fallback),
      {
        retryable: decision.retryable,
        stopQueue: decision.stopQueue,
        retryAfterMs: decision.retryAfterMs
      }
    );
  }

  function scorePdfCandidate(item) {
    const label = normalizeEvidenceText(item.downloadLabel);
    const url = item.downloadUrl || '';
    let score = 0;
    if (item.type === 'article') score += 50;
    if (/^PDF\s*下载$/iu.test(label)) score += 80;
    if (/下载\s*PDF|PDF\s*全文/iu.test(label)) score += 70;
    if (/pdfDown|dlpdf/iu.test(`${label} ${url}`)) score += 60;
    if (/\.pdf(?:[?#]|$)/iu.test(url)) score += 30;
    if (item.type === 'issue' || item.type === 'layout') score -= 100;
    return score;
  }

  function isExcludedArticlePdfUrl(input) {
    try {
      const url = new URL(String(input));
      return (
        url.protocol === 'https:' &&
        url.hostname.toLowerCase() === 'a.cnki.net' &&
        /^\/gw\/api\/get\/pdf\/ads\//iu.test(url.pathname)
      );
    } catch (_error) {
      return false;
    }
  }

  function isOfficialArticleDownloadUrl(input) {
    try {
      const url = new URL(String(input));
      return (
        url.protocol === 'https:' &&
        url.hostname.toLowerCase() === 'bar.cnki.net' &&
        url.pathname.replace(/\/+$/u, '') === '/bar/download/order' &&
        Boolean(normalizeEvidenceText(url.searchParams.get('id')))
      );
    } catch (_error) {
      return false;
    }
  }

  function hasExplicitArticlePdfControlEvidence(candidate) {
    const label = normalizeEvidenceText(candidate && candidate.downloadLabel);
    if (/CAJ/iu.test(label) && !/PDF/iu.test(label)) return false;
    return (
      /(?:^|\s)(?:PDF\s*下载|下载\s*PDF|PDF\s*全文)(?:\s|$)/iu.test(label) ||
      /(?:^|\s)(?:pdfDown|btn-dlpdf|dlpdf)(?:\s|$)/iu.test(label)
    );
  }

  function selectArticlePdfCandidate(candidates) {
    const eligible = Array.from(candidates || []).filter((candidate) => {
      if (!candidate || candidate.type !== 'article' || !candidate.downloadUrl) return false;
      if (!isAllowedCnkiUrl(candidate.downloadUrl) || isExcludedArticlePdfUrl(candidate.downloadUrl)) return false;
      return hasExplicitArticlePdfControlEvidence(candidate);
    });
    eligible.sort((left, right) => {
      const officialDifference = Number(isOfficialArticleDownloadUrl(right.downloadUrl)) - Number(isOfficialArticleDownloadUrl(left.downloadUrl));
      return officialDifference || scorePdfCandidate(right) - scorePdfCandidate(left);
    });
    return eligible[0] || null;
  }

  function buildArticleDownloadResolution(candidate, articleUrl) {
    if (!candidate || !candidate.downloadUrl || !hasExplicitArticlePdfControlEvidence(candidate)) return null;
    const url = resolveAllowedUrl(candidate.downloadUrl, articleUrl);
    const sourceUrl = resolveAllowedUrl(articleUrl, 'https://kns.cnki.net/');
    if (!url || !sourceUrl || isExcludedArticlePdfUrl(url)) return null;
    return {
      url,
      mode: isOfficialArticleDownloadUrl(url) ? 'page-native' : 'verified',
      sourceUrl
    };
  }

  function isArticleDetailUrl(input) {
    try {
      const url = new URL(String(input));
      return (
        isAllowedCnkiUrl(url.href) &&
        ['kns.cnki.net', 'www.cnki.net'].includes(url.hostname.toLowerCase()) &&
        /\/(?:kcms2?|KCMS)\/(?:article\/abstract|detail)/iu.test(url.pathname)
      );
    } catch (_error) {
      return false;
    }
  }

  function isTrustedNativeFrameParent(input) {
    try {
      const url = new URL(String(input));
      return (
        url.protocol === 'https:' &&
        url.hostname.toLowerCase() === 'navi.cnki.net'
      );
    } catch (_error) {
      return false;
    }
  }

  function buildNativeArticleFrameAction(pageUrl, candidate, parentUrl) {
    if (!isArticleDetailUrl(pageUrl) || !isTrustedNativeFrameParent(parentUrl)) {
      return { kind: 'error', code: 'native_failed' };
    }
    const resolution = buildArticleDownloadResolution(candidate, pageUrl);
    if (!resolution || resolution.mode !== 'page-native') {
      return { kind: 'error', code: 'no_pdf_link' };
    }
    return { kind: 'download', url: resolution.url };
  }

  function buildKnownDownloadResolution(item, baseUrl) {
    const entry = item || {};
    const url = resolveAllowedUrl(entry.downloadUrl, baseUrl || 'https://navi.cnki.net/');
    if (!url || isExcludedArticlePdfUrl(url)) return null;
    const sourceUrl = resolveAllowedUrl(entry.articleUrl, baseUrl) || resolveAllowedUrl(baseUrl, 'https://navi.cnki.net/');
    if (isOfficialArticleDownloadUrl(url) && !isArticleDetailUrl(sourceUrl)) return null;
    return {
      url,
      mode: isOfficialArticleDownloadUrl(url) ? 'page-native' : 'verified',
      sourceUrl
    };
  }

  function classifyNativeDownloadFrame(snapshot) {
    const input = snapshot || {};
    const url = String(input.url || '');
    const title = normalizeEvidenceText(input.title);
    const pageText = normalizeEvidenceText(input.text).slice(0, 2000);
    if (/来源应用不正确(?:\s*\(?(?:01)?\)?)?/u.test(`${title} ${pageText}`)) return 'source_invalid';
    const escapedTitle = title.replace(/[<>&]/gu, ' ');
    const escapedText = pageText.replace(/[<>&]/gu, ' ');
    const accessKind = looksLikeAccessBlock(`<title>${escapedTitle}</title><p>${escapedText}</p>`, url);
    if (accessKind) return accessKind;
    try {
      const parsed = new URL(url);
      if (parsed.hostname.toLowerCase() === 'bar.cnki.net' && /\/bar\/ErrorMsg\.html$/iu.test(parsed.pathname)) {
        return 'native_failed';
      }
    } catch (_error) {
      return null;
    }
    return null;
  }

  function isTrustedNativeDownloadMessage(data, origin) {
    if (!data || typeof data !== 'object' || !isAllowedCnkiUrl(origin)) return false;
    if (data.source !== APP_ID || data.type !== NATIVE_MESSAGE_TYPE) return false;
    if (typeof data.token !== 'string' || !data.token.startsWith(NATIVE_FRAME_PREFIX)) return false;
    if (data.event === 'started') {
      try {
        return (
          new URL(String(origin)).hostname.toLowerCase() === 'kns.cnki.net' &&
          isOfficialArticleDownloadUrl(data.url) &&
          isArticleDetailUrl(data.articleUrl)
        );
      } catch (_error) {
        return false;
      }
    }
    if (data.event === 'navigating') {
      try {
        return new URL(String(origin)).hostname.toLowerCase() === 'kns.cnki.net';
      } catch (_error) {
        return false;
      }
    }
    return (
      data.event === 'error' &&
      ['captcha', 'login', 'payment', 'forbidden', 'quota', 'source_invalid', 'native_failed', 'native_handoff_failed', 'no_pdf_link', 'opaque_control'].includes(data.code)
    );
  }

  function decideNativeDownloadMessage(pending, data) {
    const state = pending || {};
    const message = data || {};
    if (message.event === 'started') {
      if (state.settled || state.started) return 'ignore';
      if (!isOfficialArticleDownloadUrl(state.expectedUrl) || !isOfficialArticleDownloadUrl(message.url)) {
        return 'reject-mismatch';
      }
      if (canonicalDownloadKey(message.articleUrl) !== canonicalDownloadKey(state.sourceUrl)) return 'reject-mismatch';
      return 'start-grace';
    }
    if (message.event === 'navigating') {
      return !state.settled && state.started ? 'extend-grace' : 'ignore';
    }
    if (message.event === 'error') return state.settled ? 'ignore' : 'reject-error';
    return 'ignore';
  }

  async function resolveArticlePdf(item) {
    if (!item.articleUrl || !isAllowedCnkiUrl(item.articleUrl)) {
      throw new AssistantError('no_pdf_link', errorMessage('no_pdf_link'), { manual: true });
    }
    const response = await gmRequest({
      url: item.articleUrl,
      responseType: 'text',
      timeoutMs: REQUEST_TIMEOUT_MS,
      deadlineMs: REQUEST_TIMEOUT_MS + 5000
    });
    const finalUrl = response.finalUrl || item.articleUrl;
    if (!isAllowedCnkiUrl(finalUrl)) {
      throw new AssistantError('off_host', errorMessage('off_host'), { manual: true, stopQueue: true });
    }
    const status = Number(response.status || 0);
    const headers = parseResponseHeaders(response.responseHeaders);
    const retryAfterMs = parseRetryAfter(headers.get('retry-after'));
    if (status === 401) throw new AssistantError('login', accessMessage('login'), { stopQueue: true });
    if (status === 402) throw new AssistantError('payment', accessMessage('payment'), { stopQueue: true });
    if (status === 403) throw new AssistantError('forbidden', accessMessage('forbidden'), { stopQueue: true });
    if (status === 429) throw new AssistantError('rate_limit', errorMessage('rate_limit'), { retryable: true, retryAfterMs });
    if ([408, 425, 500, 502, 503, 504].includes(status)) {
      throw new AssistantError('transient', errorMessage('transient'), { retryable: true, retryAfterMs });
    }
    if (status < 200 || status >= 300) {
      throw new AssistantError('network', `详情页请求失败（HTTP ${status || '未知'}）`, { retryable: status >= 500 });
    }

    const html = responseHeadersToTextBody(response);
    const block = looksLikeAccessBlock(html, finalUrl);
    if (block) throw new AssistantError(block, accessMessage(block), { stopQueue: true });
    const parsed = parseHtmlDocument(html, finalUrl);
    const detailContext = {
      pageKind: 'article',
      baseUrl: finalUrl,
      documentTitle: item.title,
      newspaper: item.newspaper,
      date: item.date
    };
    const selectedCandidate = selectArticlePdfCandidate(extractDirectPdfItems(parsed, detailContext));
    if (selectedCandidate) {
      const resolution = buildArticleDownloadResolution(selectedCandidate, finalUrl);
      if (resolution) return resolution;
    }

    const opaquePdfControl = Array.from(parsed.querySelectorAll('[id*="pdf" i], [name*="pdf" i], [class*="pdf" i], button, a'))
      .some((element) => elementHasPdfEvidence(element, candidateLabel(element), rawUrlFromElement(element)));
    if (opaquePdfControl) {
      throw new AssistantError('opaque_control', errorMessage('opaque_control'), { manual: true });
    }
    throw new AssistantError('no_pdf_link', errorMessage('no_pdf_link'), { manual: true });
  }

  async function fetchVerifiedPdf(url, item) {
    if (!isAllowedCnkiUrl(url)) throw new AssistantError('off_host', errorMessage('off_host'), { manual: true });
    let response;
    try {
      response = await gmRequest({
        url,
        responseType: 'arraybuffer',
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        deadlineMs: DOWNLOAD_TIMEOUT_MS + 5000,
        onprogress: (progress, handle) => {
          if (
            (Number.isFinite(progress.loaded) && progress.loaded > MAX_PDF_BYTES) ||
            (Number.isFinite(progress.total) && progress.total > MAX_PDF_BYTES)
          ) {
            item._sizeLimitExceeded = true;
            try {
              if (handle && typeof handle.abort === 'function') handle.abort();
            } catch (_error) {
              // The size guard outcome is shown after the request settles.
            }
            return;
          }
          if (Number.isFinite(progress.total) && progress.total > 0) {
            item.progress = Math.max(0, Math.min(99, Math.round((progress.loaded / progress.total) * 100)));
            item.message = `下载 ${item.progress}%`;
            scheduleRender();
          } else if (Number.isFinite(progress.loaded)) {
            item.message = `已接收 ${(progress.loaded / 1024 / 1024).toFixed(1)} MiB`;
            scheduleRender();
          }
        }
      });
    } catch (error) {
      if (item._sizeLimitExceeded) {
        delete item._sizeLimitExceeded;
        throw new AssistantError('too_large', errorMessage('too_large'), { manual: true });
      }
      throw error;
    }
    if (item._sizeLimitExceeded) {
      delete item._sizeLimitExceeded;
      throw new AssistantError('too_large', errorMessage('too_large'), { manual: true });
    }
    const body = await responseBodyToArrayBuffer(response, MAX_PDF_BYTES);
    const decision = decideResponse({
      status: response.status,
      finalUrl: response.finalUrl || url,
      requestUrl: url,
      responseHeaders: response.responseHeaders,
      body,
      maxBytes: MAX_PDF_BYTES
    });
    if (!decision.ok) throw responseErrorFromDecision(decision);
    return {
      blob: new Blob([body], { type: 'application/pdf' }),
      decision,
      finalUrl: response.finalUrl || url
    };
  }

  function gmDownloadPromise(downloadUrl, filename) {
    return new Promise((resolve, reject) => {
      if (typeof GM_download !== 'function') {
        reject(new AssistantError('save_unavailable', errorMessage('save_unavailable'), { stopQueue: true, manual: true }));
        return;
      }
      let handle = null;
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        if (runtime.queue.activeDownload === activeDownload) runtime.queue.activeDownload = null;
        callback(value);
      };
      const activeDownload = {
        abort() {
          try {
            if (handle && typeof handle.abort === 'function') handle.abort();
          } finally {
            finish(reject, new AssistantError('cancelled', errorMessage('cancelled')));
          }
        }
      };
      try {
        handle = GM_download({
          url: downloadUrl,
          name: filename,
          saveAs: runtime.settings.saveAs,
          conflictAction: 'uniquify',
          timeout: DOWNLOAD_TIMEOUT_MS,
          onload: () => finish(resolve),
          onerror: (detail) => {
            const code = detail && detail.error;
            const unsupported = ['not_enabled', 'not_whitelisted', 'not_permitted', 'not_supported'].includes(code);
            finish(reject, new AssistantError(
              unsupported ? 'save_unavailable' : 'save_failed',
              errorMessage(unsupported ? 'save_unavailable' : 'save_failed'),
              { stopQueue: unsupported, manual: unsupported, cause: detail }
            ));
          },
          ontimeout: () => finish(reject, new AssistantError('save_failed', '浏览器保存超时'))
        });
        if (!settled) runtime.queue.activeDownload = activeDownload;
      } catch (error) {
        finish(reject, new AssistantError('save_unavailable', errorMessage('save_unavailable'), { stopQueue: true, manual: true, cause: error }));
      }
    });
  }

  async function saveVerifiedBlob(blob, filename, item) {
    try {
      await gmDownloadPromise(blob, filename);
      return;
    } catch (firstError) {
      if (!(firstError instanceof AssistantError) || firstError.code !== 'save_unavailable') throw firstError;
    }

    const objectUrl = URL.createObjectURL(blob);
    try {
      await gmDownloadPromise(objectUrl, filename);
      URL.revokeObjectURL(objectUrl);
    } catch (secondError) {
      runtime.blobUrls.set(item.id, objectUrl);
      item.manualBlobUrl = objectUrl;
      throw new AssistantError('save_unavailable', errorMessage('save_unavailable'), {
        stopQueue: true,
        manual: true,
        cause: secondError
      });
    }
  }

  function nativeDownloadError(code) {
    const message = ['captcha', 'login', 'payment', 'forbidden', 'quota'].includes(code)
      ? accessMessage(code)
      : errorMessage(code, errorMessage('native_failed'));
    return new AssistantError(code, message, { stopQueue: true });
  }

  function cleanupNativeDownload(token) {
    const pending = runtime.nativeDownloads.get(token);
    if (!pending) return;
    if (pending.settleTimer) clearTimeout(pending.settleTimer);
    try {
      pending.frame.remove();
    } catch (_error) {
      // A removed frame is already clean.
    }
    runtime.nativeDownloads.delete(token);
  }

  function cleanupAllNativeDownloads() {
    for (const token of Array.from(runtime.nativeDownloads.keys())) cleanupNativeDownload(token);
  }

  function handleNativeDownloadMessage(event) {
    const data = event && event.data;
    if (!isTrustedNativeDownloadMessage(data, event && event.origin)) return;
    const pending = runtime.nativeDownloads.get(data.token);
    if (!pending || event.source !== pending.frame.contentWindow) return;

    const action = decideNativeDownloadMessage(pending, data);
    if (action === 'ignore') return;
    if (action === 'start-grace' || action === 'extend-grace') {
      if (action === 'start-grace') pending.started = true;
      if (pending.settleTimer) {
        clearTimeout(pending.settleTimer);
        pending.settleTimer = null;
      }
      pending.settleTimer = setTimeout(() => {
        if (pending.settled) return;
        pending.settled = true;
        pending.settleTimer = null;
        if (runtime.queue.activeDownload === pending.activeDownload) runtime.queue.activeDownload = null;
        pending.resolve({ handedOff: true });
        cleanupNativeDownload(data.token);
      }, action === 'extend-grace' ? NATIVE_HANDOFF_TIMEOUT_MS : NATIVE_HANDOFF_SETTLE_MS);
      return;
    }

    const error = nativeDownloadError(action === 'reject-mismatch' ? 'native_handoff_failed' : data.code);
    if (action === 'reject-mismatch' || action === 'reject-error') {
      pending.settled = true;
      if (runtime.queue.activeDownload === pending.activeDownload) runtime.queue.activeDownload = null;
      pending.reject(error);
      cleanupNativeDownload(data.token);
      return;
    }
  }

  function findOfficialArticlePdfControl(root) {
    if (!root || !root.querySelectorAll) return null;
    const candidates = [];
    const selector = 'a[href], [data-pdf-url], [data-download-url], [id*="pdf" i], [name*="pdf" i], [class*="pdf" i]';
    for (const element of root.querySelectorAll(selector)) {
      if (elementLooksHidden(element)) continue;
      const rawUrl = rawUrlFromElement(element);
      const downloadUrl = resolveAllowedUrl(rawUrl, location.href);
      const downloadLabel = candidateLabel(element);
      if (!downloadUrl || !elementHasPdfEvidence(element, downloadLabel, rawUrl)) continue;
      candidates.push({
        type: 'article',
        downloadUrl,
        downloadLabel,
        element
      });
    }
    return selectArticlePdfCandidate(candidates);
  }

  function runNativeDownloadFrame() {
    const token = String(window.name || '');
    if (!token.startsWith(NATIVE_FRAME_PREFIX) || window.parent === window) return;
    const send = (event, detail) => {
      window.parent.postMessage({
        source: APP_ID,
        type: NATIVE_MESSAGE_TYPE,
        token,
        event,
        ...(detail || {})
      }, 'https://navi.cnki.net');
    };
    const run = () => {
      const accessCode = classifyNativeDownloadFrame({
        url: location.href,
        title: document.title,
        text: document.body ? document.body.innerText : ''
      });
      if (accessCode) {
        send('error', { code: accessCode });
        return;
      }

      const parentHint = document.referrer || (
        location.ancestorOrigins && location.ancestorOrigins.length
          ? location.ancestorOrigins[0]
          : ''
      );
      const selected = findOfficialArticlePdfControl(document);
      const action = buildNativeArticleFrameAction(location.href, selected, parentHint);
      if (action.kind !== 'download' || !selected || !selected.element) {
        const opaquePdfControl = Array.from(document.querySelectorAll('[id*="pdf" i], [name*="pdf" i], [class*="pdf" i], button, a'))
          .some((element) => elementHasPdfEvidence(element, candidateLabel(element), rawUrlFromElement(element)));
        send('error', { code: opaquePdfControl ? 'opaque_control' : action.code });
        return;
      }

      send('started', { url: action.url, articleUrl: location.href });
      try {
        let navigationReported = false;
        const reportNavigation = () => {
          if (navigationReported) return;
          navigationReported = true;
          send('navigating');
        };
        window.addEventListener('beforeunload', reportNavigation, { once: true });
        window.addEventListener('pagehide', reportNavigation, { once: true });
        selected.element.target = '_self';
        selected.element.removeAttribute('download');
        selected.element.click();
      } catch (_error) {
        send('error', { code: 'native_handoff_failed' });
        return;
      }
    };
    if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', run, { once: true });
    else setTimeout(run, 0);
  }

  function handOffOfficialDownload(resolution, item) {
    return new Promise((resolve, reject) => {
      const url = resolution && resolution.url;
      const sourceUrl = resolution && resolution.sourceUrl;
      if (!isOfficialArticleDownloadUrl(url) || !isArticleDetailUrl(sourceUrl) || !document.body) {
        reject(new AssistantError('native_handoff_failed', errorMessage('native_handoff_failed'), { stopQueue: true }));
        return;
      }

      const safeItemId = String(item && item.id || 'item').replace(/[^a-z0-9_-]/giu, '-').slice(0, 48);
      const token = `${NATIVE_FRAME_PREFIX}${safeItemId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
      const frame = document.createElement('iframe');
      frame.name = token;
      frame.hidden = true;
      frame.setAttribute('aria-hidden', 'true');
      frame.setAttribute('title', '知网 PDF 下载通道');
      frame.referrerPolicy = 'strict-origin-when-cross-origin';
      frame.src = sourceUrl;

      const pending = {
        token,
        frame,
        item,
        expectedUrl: url,
        sourceUrl,
        resolve,
        reject,
        settled: false,
        started: false,
        settleTimer: null,
        activeDownload: null,
        runId: runtime.queue.runId
      };
      const activeDownload = {
        abort() {
          if (pending.settled) return;
          pending.settled = true;
          reject(new AssistantError('cancelled', errorMessage('cancelled')));
          cleanupNativeDownload(token);
        }
      };
      pending.activeDownload = activeDownload;
      runtime.nativeDownloads.set(token, pending);
      runtime.queue.activeDownload = activeDownload;

      try {
        document.body.append(frame);
      } catch (error) {
        pending.settled = true;
        if (runtime.queue.activeDownload === activeDownload) runtime.queue.activeDownload = null;
        cleanupNativeDownload(token);
        reject(new AssistantError('native_handoff_failed', errorMessage('native_handoff_failed'), {
          stopQueue: true,
          cause: error
        }));
        return;
      }

      pending.settleTimer = setTimeout(() => {
        if (pending.settled) return;
        pending.settled = true;
        if (runtime.queue.activeDownload === activeDownload) runtime.queue.activeDownload = null;
        cleanupNativeDownload(token);
        reject(new AssistantError('native_handoff_failed', errorMessage('native_handoff_failed'), { stopQueue: true }));
      }, NATIVE_HANDOFF_TIMEOUT_MS);
    });
  }

  function currentFingerprint() {
    try {
      return detectPageContext(document).fingerprint;
    } catch (_error) {
      return '';
    }
  }

  function queueContextMatches(mode, expectedPageContext, expectedPaperContext, currentPageContext, currentPaperContext) {
    return mode === 'multi'
      ? paperContextMatches(expectedPaperContext, currentPaperContext)
      : pageContextMatches(expectedPageContext, currentPageContext);
  }

  function ensureQueueContextIsCurrent() {
    const currentPageContext = detectPageContext(document);
    const currentPaperContext = buildPaperContext(document, currentPageContext);
    const matches = queueContextMatches(
      runtime.queue.contextMode,
      runtime.context,
      runtime.paperContext,
      currentPageContext,
      currentPaperContext
    );
    if (runtime.stale || !matches) {
      runtime.stale = true;
      throw new AssistantError('stale', errorMessage('stale'), { stopQueue: true });
    }
  }

  async function waitPauseAware(milliseconds) {
    let remaining = Math.max(0, milliseconds || 0);
    while (remaining > 0 || runtime.queue.paused) {
      if (runtime.queue.cancelled) throw new AssistantError('cancelled', errorMessage('cancelled'));
      if (runtime.queue.paused) {
        await sleep(200);
        continue;
      }
      const slice = Math.min(remaining, 250);
      const started = Date.now();
      await sleep(slice);
      remaining -= Math.max(1, Date.now() - started);
    }
  }

  function setItemStatus(item, status, message, progress) {
    item.status = status;
    item.message = message || '';
    if (Number.isFinite(progress)) item.progress = progress;
    scheduleRender();
  }

  async function downloadItemOnce(item) {
    ensureQueueContextIsCurrent();
    const overlay = detectVisibleAccessOverlay(document);
    if (overlay) throw new AssistantError(overlay, accessMessage(overlay), { stopQueue: true });
    if (runtime.queue.cancelled) throw new AssistantError('cancelled', errorMessage('cancelled'));

    let resolution = item.downloadUrl
      ? buildKnownDownloadResolution(item, (runtime.context && runtime.context.baseUrl) || location.href)
      : null;
    if (item.downloadUrl && !resolution) {
      throw new AssistantError('no_pdf_link', errorMessage('no_pdf_link'), { manual: true });
    }
    if (!resolution) {
      setItemStatus(item, 'resolving', '解析详情页中的 PDF 链接…', 0);
      resolution = await resolveArticlePdf(item);
      if (runtime.queue.cancelled) throw new AssistantError('cancelled', errorMessage('cancelled'));
      ensureQueueContextIsCurrent();
      item.downloadUrl = resolution.url;
      item.downloadMode = resolution.mode;
      item.downloadSourceUrl = resolution.sourceUrl;
      item.status = 'ready';
      item.message = '已解析 PDF 链接';
      scheduleRender();
    }

    if (resolution.mode === 'page-native') {
      setItemStatus(item, 'downloading', '正在后台打开文章的官方 PDF 入口…', 35);
      await handOffOfficialDownload(resolution, item);
      if (runtime.queue.cancelled) throw new AssistantError('cancelled', errorMessage('cancelled'));
      ensureQueueContextIsCurrent();
      setItemStatus(
        item,
        'done',
        '已交给浏览器下载；请在下载列表确认。若浏览器询问是否允许多个文件，请选择“允许”。',
        100
      );
      return;
    }

    setItemStatus(item, 'downloading', '正在下载并验证 PDF…', 0);
    const verified = await fetchVerifiedPdf(resolution.url, item);
    if (runtime.queue.cancelled) throw new AssistantError('cancelled', errorMessage('cancelled'));
    ensureQueueContextIsCurrent();
    item.progress = 100;
    if (!item.filename) {
      item.filename = allocateUniqueFilename(buildFilename(item), runtime.usedNames);
    }
    setItemStatus(item, 'saving', `正在保存：${item.filename}`, 100);
    await saveVerifiedBlob(verified.blob, item.filename, item);
    if (runtime.queue.cancelled) throw new AssistantError('cancelled', errorMessage('cancelled'));
    setItemStatus(item, 'done', `完成：${item.filename}`, 100);
  }

  async function processItemWithRetries(item) {
    const maximumAttempts = runtime.settings.retries + 1;
    let lastError = null;
    for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
      item.attempts = attempt;
      try {
        await downloadItemOnce(item);
        return;
      } catch (error) {
        const assistantError = error instanceof AssistantError
          ? error
          : new AssistantError('network', errorMessage('network'), { retryable: true, cause: error });
        lastError = assistantError;

        if (assistantError.code === 'cancelled') {
          setItemStatus(item, 'cancelled', errorMessage('cancelled'), item.progress || 0);
          throw assistantError;
        }

        if (assistantError.manual && item.manualBlobUrl) {
          setItemStatus(item, 'manual', assistantError.message, 100);
        } else if (assistantError.manual) {
          item.manualUrl = item.articleUrl || item.downloadUrl || item.manualUrl;
          setItemStatus(item, 'manual', assistantError.message, item.progress || 0);
        }

        const canRetry = assistantError.retryable && attempt < maximumAttempts && !assistantError.stopQueue;
        if (!canRetry) {
          if (assistantError.code === 'rate_limit') {
            assistantError.stopQueue = true;
            assistantError.message = '频率限制在重试后仍未解除，队列已停止。请稍后再试。';
          }
          if (item.status !== 'manual') setItemStatus(item, 'error', assistantError.message, item.progress || 0);
          throw assistantError;
        }

        const delay = computeRetryDelay(assistantError, attempt, Math.floor(Math.random() * 750));
        setItemStatus(item, 'retry_wait', `第 ${attempt} 次失败，${Math.ceil(delay / 1000)} 秒后重试…`, item.progress || 0);
        await waitPauseAware(delay);
      }
    }
    throw lastError || new AssistantError('network', errorMessage('network'));
  }

  function selectableItems(itemIds) {
    const requested = itemIds ? new Set(itemIds) : null;
    return runtime.items.filter((item) => {
      if (requested && !requested.has(item.id)) return false;
      if (!requested && !item.selected) return false;
      if (!item.downloadUrl && !item.articleUrl) return false;
      if (['done', 'manual_done'].includes(item.status)) return false;
      if (item.status === 'manual' && item.manualBlobUrl) return false;
      return true;
    });
  }

  function createDateJobs(dateDescriptors) {
    return (dateDescriptors || [])
      .filter((descriptor) => descriptor && descriptor.selected !== false)
      .map((descriptor) => ({
        ...descriptor,
        status: 'pending',
        articleTotal: 0,
        completed: 0,
        failed: 0,
        manual: 0,
        manualDone: 0,
        message: '',
        items: []
      }))
      .sort((left, right) => left.date.localeCompare(right.date));
  }

  function summarizeDateJob(job) {
    const items = (job && job.items) || [];
    return {
      articleTotal: items.length,
      completed: items.filter((item) => item.status === 'done').length,
      failed: items.filter((item) => item.status === 'error').length,
      manual: items.filter((item) => item.status === 'manual').length,
      manualDone: items.filter((item) => item.status === 'manual_done').length,
      cancelled: items.filter((item) => item.status === 'cancelled').length
    };
  }

  function summarizeMultiDayJobs(dateJobs, extra) {
    const jobs = dateJobs || [];
    const articleSummary = jobs.reduce((summary, job) => {
      const current = job.itemsReleased
        ? {
            completed: job.completed || 0,
            failed: job.failed || 0,
            manual: job.manual || 0,
            manualDone: job.manualDone || 0,
            cancelled: job.cancelled || 0
          }
        : summarizeDateJob(job);
      summary.completed += current.completed;
      summary.failed += current.failed;
      summary.manual += current.manual;
      summary.manualDone += current.manualDone;
      summary.cancelledArticles += current.cancelled;
      return summary;
    }, { completed: 0, failed: 0, manual: 0, manualDone: 0, cancelledArticles: 0 });
    return {
      dateJobs: jobs,
      completedDates: jobs.filter((job) => ['done', 'empty'].includes(job.status)).length,
      failedDates: jobs.filter((job) => job.status === 'error').length,
      ...articleSummary,
      stopped: false,
      cancelled: false,
      stopCode: '',
      stopMessage: '',
      ...(extra || {})
    };
  }

  function isTerminalMultiDayError(error) {
    return Boolean(
      error &&
      (
        error.stopQueue ||
        ['captcha', 'login', 'payment', 'forbidden', 'quota', 'off_host', 'source_invalid', 'rate_limit'].includes(error.code)
      )
    );
  }

  function createVerificationGate(expectedPaperContext, details) {
    let settled = false;
    let resolvePromise;
    let rejectPromise;
    const state = {
      code: 'captcha',
      ...(details || {}),
      paperFingerprint: expectedPaperContext && expectedPaperContext.paperFingerprint
    };
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    return {
      state,
      promise,
      get settled() {
        return settled;
      },
      resume(currentPaperContext, action) {
        if (settled) return false;
        settled = true;
        if (!paperContextMatches(expectedPaperContext, currentPaperContext)) {
          rejectPromise(new AssistantError(
            'stale',
            '当前报纸已经变化，不能继续原来的验证码中断任务。',
            { stopQueue: true }
          ));
          return false;
        }
        const requestedAction = action === undefined ? 'retry' : action;
        if (requestedAction === 'retry') {
          resolvePromise('retry');
          return true;
        }
        const targetIndex = requestedAction && requestedAction.type === 'resume-from'
          ? requestedAction.itemIndex
          : NaN;
        const blockedIndex = Number(state.itemIndex);
        const itemCount = Number(state.itemCount);
        if (
          !Number.isInteger(targetIndex) ||
          !Number.isInteger(blockedIndex) ||
          !Number.isInteger(itemCount) ||
          targetIndex < blockedIndex ||
          targetIndex >= itemCount
        ) {
          rejectPromise(new AssistantError(
            'resume_invalid',
            '选择的继续文章无效，任务已停止；请重新开始多日下载。',
            { stopQueue: true }
          ));
          return false;
        }
        resolvePromise({ type: 'resume-from', itemIndex: targetIndex });
        return true;
      },
      cancel(error) {
        if (settled) return false;
        settled = true;
        rejectPromise(error || new AssistantError('cancelled', errorMessage('cancelled')));
        return true;
      }
    };
  }

  async function executeMultiDayJobs(dateDescriptors, options) {
    const settings = options || {};
    const jobs = createDateJobs(dateDescriptors);
    const signal = settings.signal;
    const scanDate = settings.scanDate;
    const processItem = settings.processItem;
    const waitForResume = settings.waitForResume || (async () => {});
    const waitBetweenItems = settings.waitBetweenItems || (async () => {});
    const waitForVerification = typeof settings.waitForVerification === 'function'
      ? settings.waitForVerification
      : null;
    const onUpdate = settings.onUpdate || (() => {});
    const releaseItems = settings.releaseItems || null;
    if (typeof scanDate !== 'function' || typeof processItem !== 'function') {
      throw new AssistantError('multi_day_invalid', '多日任务缺少扫描或下载处理器。');
    }

    const isCancelled = () => Boolean((signal && signal.aborted) || (settings.isCancelled && settings.isCancelled()));
    const cancelFrom = (startIndex) => {
      for (let index = startIndex; index < jobs.length; index += 1) {
        if (!['done', 'empty', 'error'].includes(jobs[index].status)) jobs[index].status = 'cancelled';
        for (const item of jobs[index].items || []) {
          if (!['done', 'error', 'manual', 'manual_done'].includes(item.status)) item.status = 'cancelled';
        }
        Object.assign(jobs[index], summarizeDateJob(jobs[index]));
      }
      onUpdate(null, jobs);
      return summarizeMultiDayJobs(jobs, { cancelled: true });
    };
    const waitAtBoundary = async (operation, startIndex) => {
      try {
        await operation();
      } catch (error) {
        if (isCancelled() || (error && error.code === 'cancelled')) return cancelFrom(startIndex);
        throw error;
      }
      return isCancelled() ? cancelFrom(startIndex) : null;
    };

    for (let dateIndex = 0; dateIndex < jobs.length; dateIndex += 1) {
      const job = jobs[dateIndex];
      let cancelledResult = await waitAtBoundary(waitForResume, dateIndex);
      if (cancelledResult) return cancelledResult;
      if (dateIndex > 0) {
        cancelledResult = await waitAtBoundary(waitBetweenItems, dateIndex);
        if (cancelledResult) return cancelledResult;
      }

      job.status = 'scanning';
      job.message = '正在读取当日文章列表…';
      onUpdate(job, jobs);
      let scanResult;
      try {
        scanResult = await scanDate(job);
      } catch (error) {
        if (isCancelled() || (error && error.code === 'cancelled')) return cancelFrom(dateIndex);
        job.status = 'error';
        job.message = (error && error.message) || errorMessage(error && error.code);
        onUpdate(job, jobs);
        if (isTerminalMultiDayError(error)) {
          return summarizeMultiDayJobs(jobs, {
            stopped: true,
            stopCode: error.code || 'network',
            stopMessage: job.message
          });
        }
        continue;
      }

      job.items = (scanResult && Array.isArray(scanResult.items)) ? scanResult.items : [];
      job.pageCount = Number(scanResult && scanResult.pageCount) || 1;
      job.pagesRead = Number(scanResult && scanResult.pagesRead) || 1;
      job.cappedPageCount = Number(scanResult && scanResult.cappedPageCount) || 0;
      job.truncated = job.cappedPageCount > 0;
      job.articleTotal = job.items.length;
      if (!job.items.length) {
        job.status = 'empty';
        job.message = '当日没有可处理文章。';
        onUpdate(job, jobs);
        continue;
      }

      job.status = 'downloading';
      job.message = `正在处理 ${job.items.length} 篇文章…`;
      onUpdate(job, jobs);
      for (let itemIndex = 0; itemIndex < job.items.length; itemIndex += 1) {
        let cancelledResult = await waitAtBoundary(waitForResume, dateIndex);
        if (cancelledResult) return cancelledResult;
        if (itemIndex > 0) {
          cancelledResult = await waitAtBoundary(waitBetweenItems, dateIndex);
          if (cancelledResult) return cancelledResult;
        }
        const item = job.items[itemIndex];
        let itemFinished = false;
        while (!itemFinished) {
          try {
            await processItem(item, job);
            itemFinished = true;
          } catch (error) {
            let handledError = error;
            if (isCancelled() || (handledError && handledError.code === 'cancelled')) return cancelFrom(dateIndex);

            if (handledError && handledError.code === 'captcha' && waitForVerification) {
              item.status = 'verification';
              item.message = '检测到知网安全验证；请打开原页完成人工验证，然后点击“验证完成，重试并继续”。';
              job.status = 'verification';
              job.message = `等待人工验证：${item.title || '当前文章'}`;
              Object.assign(job, summarizeDateJob(job));
              onUpdate(job, jobs);
              try {
                const action = await waitForVerification(handledError, {
                  job,
                  item,
                  dateIndex,
                  itemIndex,
                  jobs
                });
                if (isCancelled()) return cancelFrom(dateIndex);
                const targetIndex = action === 'retry'
                  ? itemIndex
                  : (action && action.type === 'resume-from' ? action.itemIndex : NaN);
                if (
                  !Number.isInteger(targetIndex) ||
                  targetIndex < itemIndex ||
                  targetIndex >= job.items.length
                ) {
                  throw new AssistantError(
                    'resume_invalid',
                    '选择的继续文章无效，任务已停止；请重新开始多日下载。',
                    { stopQueue: true }
                  );
                }
                if (targetIndex === itemIndex) {
                  item.status = 'pending';
                  item.message = '验证已完成，正在重试当前文章…';
                  job.status = 'downloading';
                  job.message = `正在继续处理 ${job.items.length} 篇文章…`;
                  Object.assign(job, summarizeDateJob(job));
                  onUpdate(job, jobs);
                  continue;
                }
                for (let skippedIndex = itemIndex; skippedIndex < targetIndex; skippedIndex += 1) {
                  const skippedItem = job.items[skippedIndex];
                  skippedItem.status = 'manual_done';
                  skippedItem.message = '已由用户手动下载并标记为已处理。';
                  skippedItem.progress = 100;
                }
                job.status = 'downloading';
                job.message = `已标记 ${targetIndex - itemIndex} 篇为手动处理，将从“${job.items[targetIndex].title || '所选文章'}”继续。`;
                Object.assign(job, summarizeDateJob(job));
                onUpdate(job, jobs);
                itemFinished = true;
                itemIndex = targetIndex - 1;
                break;
              } catch (waitError) {
                handledError = waitError;
              }
            }

            if (isCancelled() || (handledError && handledError.code === 'cancelled')) return cancelFrom(dateIndex);
            const wasWaitingForVerification = item.status === 'verification';
            if (!['manual', 'error'].includes(item.status)) {
              item.status = handledError && handledError.manual ? 'manual' : 'error';
            }
            if (wasWaitingForVerification || !item.message) {
              item.message = (handledError && handledError.message) || errorMessage(handledError && handledError.code);
            }
            if (isTerminalMultiDayError(handledError)) {
              job.status = 'error';
              job.message = item.message;
              Object.assign(job, summarizeDateJob(job));
              onUpdate(job, jobs);
              return summarizeMultiDayJobs(jobs, {
                stopped: true,
                stopCode: handledError.code || 'network',
                stopMessage: job.message
              });
            }
            itemFinished = true;
          }
        }
        if (isCancelled()) return cancelFrom(dateIndex);
        Object.assign(job, summarizeDateJob(job));
        onUpdate(job, jobs);
      }

      job.status = 'done';
      job.message = job.truncated
        ? `当日处理完成；列表共 ${job.pageCount} 页，按安全上限读取 ${job.pagesRead}/${job.pageCount} 页。`
        : '当日处理完成。';
      Object.assign(job, summarizeDateJob(job));
      onUpdate(job, jobs);
      if (releaseItems) {
        const retainedItems = releaseItems(job);
        job.items = Array.isArray(retainedItems) ? retainedItems : [];
        job.itemsReleased = true;
        onUpdate(job, jobs);
      }
    }
    return summarizeMultiDayJobs(jobs);
  }

  async function runQueue(itemIds) {
    if (runtime.queue.running || runtime.scanning) return;
    const items = selectableItems(itemIds);
    if (!items.length) {
      setBanner('warning', '没有可下载的已选项目。');
      return;
    }
    try {
      ensureQueueContextIsCurrent();
    } catch (error) {
      setBanner('error', error.message);
      return;
    }

    runtime.queue.running = true;
    runtime.queue.contextMode = 'single';
    runtime.queue.paused = false;
    runtime.queue.cancelled = false;
    runtime.queue.stopReason = '';
    runtime.queue.runId += 1;
    setBanner(
      'info',
      `开始串行处理 ${items.length} 项；文章 PDF 会由当前日期页交给浏览器下载，遇到登录、付费或验证码会立即停止。`
    );
    scheduleRender();

    try {
      for (let index = 0; index < items.length; index += 1) {
        if (runtime.queue.cancelled) throw new AssistantError('cancelled', errorMessage('cancelled'));
        if (index > 0) {
          const jitter = Math.floor(Math.random() * 1000);
          setBanner('info', `限速等待 ${Math.ceil((runtime.settings.intervalMs + jitter) / 1000)} 秒后处理下一项…`);
          await waitPauseAware(runtime.settings.intervalMs + jitter);
        }

        const item = items[index];
        runtime.queue.currentItemId = item.id;
        try {
          await processItemWithRetries(item);
        } catch (error) {
          const assistantError = error instanceof AssistantError
            ? error
            : new AssistantError('network', errorMessage('network'), { cause: error });
          if (assistantError.stopQueue) {
            runtime.queue.stopReason = assistantError.message;
            throw assistantError;
          }
          if (assistantError.code === 'cancelled') throw assistantError;
          // A non-access error belongs to this item; continue after the normal interval.
        }
      }
      const completed = items.filter((item) => item.status === 'done').length;
      const failed = items.filter((item) => ['error', 'manual'].includes(item.status)).length;
      setBanner(failed ? 'warning' : 'success', `队列结束：完成 ${completed}，失败或需手动 ${failed}。`);
    } catch (error) {
      const assistantError = error instanceof AssistantError
        ? error
        : new AssistantError('network', errorMessage('network'), { cause: error });
      if (assistantError.code === 'cancelled') {
        setBanner(runtime.queue.stopReason ? 'error' : 'warning', runtime.queue.stopReason || errorMessage('cancelled'));
      }
      else setBanner('error', assistantError.message || errorMessage(assistantError.code));
    } finally {
      runtime.queue.running = false;
      runtime.queue.paused = false;
      runtime.queue.activeRequest = null;
      runtime.queue.activeDownload = null;
      runtime.queue.currentItemId = '';
      scheduleRender();
    }
  }

  function waitForManualVerification(_error, context) {
    const job = context && context.job;
    const item = context && context.item;
    if (!job || !item || runtime.queue.verificationGate) {
      return Promise.reject(new AssistantError(
        'captcha',
        '验证码等待状态无效，任务已停止；请刷新后重新开始。',
        { stopQueue: true }
      ));
    }
    const gate = createVerificationGate(runtime.paperContext, {
      date: job.date,
      itemId: item.id,
      itemIndex: context.itemIndex,
      itemCount: job.items.length,
      title: item.title || '当前文章',
      articleUrl: item.articleUrl || item.manualUrl || ''
    });
    runtime.queue.verificationGate = gate;
    runtime.queue.awaitingVerification = gate.state;
    runtime.multiDay.currentDate = job.date;
    runtime.items = job.items;
    setBanner(
      'warning',
      '检测到知网安全验证。请打开原页人工完成验证，然后点击“验证完成，重试并继续”；脚本不会处理验证码。'
    );
    scheduleRender();
    return gate.promise.finally(() => {
      if (runtime.queue.verificationGate === gate) {
        runtime.queue.verificationGate = null;
        runtime.queue.awaitingVerification = null;
        scheduleRender();
      }
    });
  }

  function resolveVerificationResumeAction(awaitingVerification, dateJobs, request) {
    const waiting = awaitingVerification || {};
    const requested = request || {};
    const targetTitle = waiting.title || '当前文章';
    if (requested.type === 'retry-current') {
      return { ok: true, action: 'retry', targetTitle };
    }
    if (requested.type !== 'resume-from-item') return { ok: false, code: 'invalid-request' };

    const itemId = normalizeEvidenceText(requested.itemId);
    const jobDate = normalizeEvidenceText(requested.jobDate);
    if (!itemId || !jobDate) return { ok: false, code: 'missing-target' };
    if (!waiting.date || jobDate !== waiting.date) return { ok: false, code: 'date-mismatch' };

    const job = (dateJobs || []).find((candidate) => candidate.date === waiting.date);
    const targetIndex = job && Array.isArray(job.items)
      ? job.items.findIndex((candidate) => candidate.id === itemId)
      : -1;
    if (!job || targetIndex < 0) return { ok: false, code: 'missing-target' };
    if (!Number.isInteger(waiting.itemIndex) || targetIndex < waiting.itemIndex) {
      return { ok: false, code: 'invalid-target' };
    }
    return {
      ok: true,
      action: { type: 'resume-from', itemIndex: targetIndex },
      targetTitle: job.items[targetIndex].title || '所选文章'
    };
  }

  function resumeAfterVerification(request) {
    const gate = runtime.queue.verificationGate;
    if (!gate || !runtime.queue.awaitingVerification) return false;
    const currentPage = detectPageContext(document);
    const currentPaper = buildPaperContext(document, currentPage);
    const resolved = resolveVerificationResumeAction(
      runtime.queue.awaitingVerification,
      runtime.dateJobs,
      request
    );
    if (!resolved.ok) {
      setBanner('error', '选择的继续文章无效；请在当前验证码日期中选择被拦截文章或其后的文章。');
      scheduleRender();
      return false;
    }
    const { action, targetTitle } = resolved;
    const resumed = gate.resume(currentPaper, action);
    if (resumed) {
      setBanner(
        'info',
        action === 'retry' || action.itemIndex === runtime.queue.awaitingVerification.itemIndex
          ? '正在重试被验证码中断的文章；成功后将按原顺序继续。'
          : `已确认前面的文章由你手动处理，正在从“${targetTitle}”继续。`
      );
    }
    scheduleRender();
    return resumed;
  }

  function resolveMultiDayItemRequest(dateJobs, jobDate, itemId, busy) {
    if (busy) return { ok: false, code: 'busy' };
    const job = (dateJobs || []).find((candidate) => candidate.date === jobDate);
    const itemIndex = job && Array.isArray(job.items)
      ? job.items.findIndex((candidate) => candidate.id === itemId)
      : -1;
    if (!job || itemIndex < 0) return { ok: false, code: 'missing' };
    const item = job.items[itemIndex];
    if (['done', 'manual_done'].includes(item.status) || item.manualBlobUrl) {
      return { ok: false, code: 'complete' };
    }
    const hasSource = Boolean(item.articleUrl || item.downloadUrl);
    const needsRefresh = !hasSource && Boolean(
      item.id &&
      item.date &&
      ['error', 'manual', 'cancelled', 'retry_wait', 'pending', 'ready'].includes(item.status)
    );
    if (!hasSource && !needsRefresh) return { ok: false, code: 'unavailable' };
    return { ok: true, job, item, itemIndex, needsRefresh };
  }

  function reacquireDateItem(snapshot, freshItems) {
    const source = snapshot || {};
    const candidates = (freshItems || []).filter((candidate) => (
      candidate &&
      (candidate.articleUrl || candidate.downloadUrl) &&
      (!source.date || !candidate.date || candidate.date === source.date)
    ));
    const uniqueMatch = (predicate) => {
      const matches = candidates.filter(predicate);
      return matches.length === 1 ? matches[0] : null;
    };

    let fresh = null;
    if (source.sourceId) {
      fresh = uniqueMatch((candidate) => (
        normalizeEvidenceText(candidate.sourceId) === normalizeEvidenceText(source.sourceId)
      ));
    }
    if (!fresh && source.id) fresh = uniqueMatch((candidate) => candidate.id === source.id);
    if (!fresh && source.title) {
      const signature = (candidate) => [
        normalizeEvidenceText(candidate.title),
        normalizeEvidenceText(candidate.author),
        normalizeEvidenceText(candidate.pageNo),
        normalizeEvidenceText(candidate.column)
      ].join('|');
      const expectedSignature = signature(source);
      fresh = uniqueMatch((candidate) => signature(candidate) === expectedSignature);
    }
    if (!fresh) return null;

    return {
      ...fresh,
      id: source.id || fresh.id,
      selected: true,
      status: fresh.downloadUrl ? 'ready' : 'pending',
      message: fresh.downloadUrl ? '已重新获取 PDF 链接' : '已重新获取文章原页，下载时解析 PDF 链接',
      progress: 0,
      attempts: 0
    };
  }

  async function runMultiDayItem(jobDate, itemId) {
    const request = resolveMultiDayItemRequest(
      runtime.dateJobs,
      jobDate,
      itemId,
      runtime.queue.running || runtime.scanning || runtime.multiDay.discovering
    );
    if (!request.ok) {
      const message = request.code === 'busy'
        ? '当前队列仍在运行；请先等待结束或取消后再下载本项。'
        : (request.code === 'complete' ? '该文章已经处理完成。' : '该文章当前无法单独下载。');
      setBanner('warning', message);
      scheduleRender();
      return;
    }

    const currentPage = detectPageContext(document);
    const currentPaper = buildPaperContext(document, currentPage);
    if (!runtime.paperContext || !paperContextMatches(runtime.paperContext, currentPaper)) {
      setBanner('error', '当前报纸已经变化，不能下载原多日任务中的文章。');
      return;
    }

    const { job, item: requestedItem, itemIndex, needsRefresh } = request;
    let item = requestedItem;
    const priorJobStatus = job.status;
    runtime.context = {
      pageKind: 'date',
      baseUrl: runtime.paperContext.detailUrl,
      documentTitle: runtime.paperContext.pname,
      newspaper: runtime.paperContext.pname,
      date: job.date,
      dateToken: job.dateToken,
      fingerprint: currentPage.fingerprint
    };
    runtime.items = job.items;
    runtime.queue.running = true;
    runtime.queue.contextMode = 'multi';
    runtime.queue.paused = false;
    runtime.queue.cancelled = false;
    runtime.queue.stopReason = '';
    runtime.queue.currentItemId = item.id;
    runtime.queue.runId += 1;
    runtime.scanAbortController = new AbortController();
    job.status = 'downloading';
    job.message = `正在单独处理“${item.title || '当前文章'}”…`;
    cleanupAllNativeDownloads();
    setBanner('info', job.message);
    scheduleRender();

    try {
      if (needsRefresh) {
        job.message = `正在重新读取 ${job.date} 的文章列表…`;
        scheduleRender();
        const scanned = await scanDateArticles(
          runtime.paperContext,
          job,
          runtime.scanAbortController.signal
        );
        const refreshed = reacquireDateItem(item, scanned.items);
        if (!refreshed) {
          throw new AssistantError('no_pdf_link', '重新读取当天列表后仍未找到这篇文章的可用下载入口。');
        }
        item = refreshed;
        job.items[itemIndex] = item;
        runtime.items = job.items;
        runtime.queue.currentItemId = item.id;
        scheduleRender();
      }
      await processItemWithRetries(item);
      setBanner('success', `本项已交给浏览器处理：“${item.title || '当前文章'}”。`);
    } catch (error) {
      const assistantError = error instanceof AssistantError
        ? error
        : new AssistantError('network', errorMessage('network'), { cause: error });
      runtime.queue.stopReason = assistantError.message;
      setBanner(assistantError.code === 'cancelled' ? 'warning' : 'error', assistantError.message);
    } finally {
      job.items[itemIndex] = compactResultItem(item);
      job.itemsReleased = true;
      job.status = priorJobStatus;
      job.message = `单项处理结果：${item.message || statusLabel(item.status)}`;
      Object.assign(job, summarizeDateJob(job));
      runtime.items = job.items;
      runtime.queue.running = false;
      runtime.queue.paused = false;
      runtime.queue.activeRequest = null;
      runtime.queue.activeDownload = null;
      runtime.queue.currentItemId = '';
      runtime.scanAbortController = null;
      scheduleRender();
    }
  }

  async function runMultiDayQueue() {
    if (runtime.queue.running || runtime.scanning || runtime.multiDay.discovering) return;
    const selectedDates = runtime.dateCatalog.filter((descriptor) => descriptor.selected);
    if (!selectedDates.length) {
      setBanner('warning', '请先读取并选择至少一个实际出版日期。');
      return;
    }
    const visibleContext = detectPageContext(document);
    const visiblePaper = buildPaperContext(document, visibleContext);
    if (!runtime.paperContext || !paperContextMatches(runtime.paperContext, visiblePaper)) {
      setBanner('error', '当前报纸已经变化，请重新读取可用日期。');
      return;
    }
    const overlay = detectVisibleAccessOverlay(document);
    if (overlay) {
      setBanner('error', accessMessage(overlay));
      return;
    }

    runtime.queue.running = true;
    runtime.queue.paused = false;
    runtime.queue.cancelled = false;
    runtime.queue.stopReason = '';
    runtime.queue.currentItemId = '';
    runtime.queue.contextMode = 'multi';
    runtime.queue.awaitingVerification = null;
    runtime.queue.verificationGate = null;
    runtime.queue.runId += 1;
    runtime.multiDay.running = true;
    runtime.multiDay.currentDate = '';
    runtime.multiDay.result = null;
    runtime.scanning = false;
    runtime.stale = false;
    runtime.scanAbortController = new AbortController();
    runtime.expandedDates.clear();
    runtime.dateJobs = createDateJobs(selectedDates);
    cleanupAllNativeDownloads();
    revokeManualBlobs();
    runtime.usedNames.clear();
    runtime.singleDay = { items: [], context: null, stale: false };
    runtime.items = [];
    setBanner('info', `开始按日期串行处理 ${selectedDates.length} 个出版日。`);
    scheduleRender();

    const retryDateScan = async (job) => {
      const maximumAttempts = runtime.settings.retries + 1;
      let lastError = null;
      for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
        try {
          const currentPage = detectPageContext(document);
          const currentPaper = buildPaperContext(document, currentPage);
          if (!paperContextMatches(runtime.paperContext, currentPaper)) {
            throw new AssistantError('stale', '当前报纸已经变化，多日任务已停止。', { stopQueue: true });
          }
          return await scanDateArticles(runtime.paperContext, job, runtime.scanAbortController.signal);
        } catch (error) {
          lastError = error instanceof AssistantError
            ? error
            : new AssistantError('network', errorMessage('network'), { retryable: true, cause: error });
          if (
            lastError.stopQueue ||
            lastError.code === 'cancelled' ||
            !lastError.retryable ||
            attempt >= maximumAttempts
          ) throw lastError;
          const delay = computeRetryDelay(lastError, attempt, 0);
          job.message = `当日列表读取失败，${Math.ceil(delay / 1000)} 秒后重试…`;
          scheduleRender();
          await waitPauseAware(delay);
        }
      }
      throw lastError || new AssistantError('network', errorMessage('network'));
    };

    try {
      const result = await executeMultiDayJobs(selectedDates, {
        signal: runtime.scanAbortController.signal,
        isCancelled: () => runtime.queue.cancelled,
        waitForResume: () => waitPauseAware(0),
        waitBetweenItems: async () => {
          const jitter = Math.floor(Math.random() * 1000);
          await waitPauseAware(runtime.settings.intervalMs + jitter);
        },
        waitForVerification: waitForManualVerification,
        scanDate: async (job) => {
          runtime.multiDay.currentDate = job.date;
          updateScanProgress(`正在读取 ${job.date} 的文章列表…`);
          const scanned = await retryDateScan(job);
          return {
            ...scanned,
            items: scanned.items.filter((item) => item.type === 'article' && (item.articleUrl || item.downloadUrl))
          };
        },
        processItem: async (item, job) => {
          runtime.context = {
            pageKind: 'date',
            baseUrl: runtime.paperContext.detailUrl,
            documentTitle: runtime.paperContext.pname,
            newspaper: runtime.paperContext.pname,
            date: job.date,
            dateToken: job.dateToken,
            fingerprint: visibleContext.fingerprint
          };
          runtime.items = job.items;
          runtime.queue.currentItemId = item.id;
          await processItemWithRetries(item);
        },
        onUpdate: (job, jobs) => {
          runtime.dateJobs = jobs;
          if (job) {
            runtime.multiDay.currentDate = job.date;
            if (job.items && job.items.length) runtime.items = job.items;
          }
          scheduleRender();
        },
        releaseItems: (job) => {
          if (runtime.multiDay.currentDate === job.date) runtime.items = [];
          return job.items.map(compactResultItem);
        }
      });
      runtime.multiDay.result = result;
      runtime.dateJobs = result.dateJobs;
      if (result.cancelled) {
        setBanner('warning', errorMessage('cancelled'));
      } else if (result.stopped) {
        runtime.queue.stopReason = result.stopMessage;
        setBanner('error', result.stopMessage || errorMessage(result.stopCode));
      } else {
        const kind = (result.failedDates || result.failed || result.manual) ? 'warning' : 'success';
        setBanner(
          kind,
          `多日任务结束：完成日期 ${result.completedDates}/${result.dateJobs.length}，文章完成 ${result.completed}，手动完成 ${result.manualDone}，失败 ${result.failed}，需手动 ${result.manual}。`
        );
      }
    } catch (error) {
      const assistantError = error instanceof AssistantError
        ? error
        : new AssistantError('network', errorMessage('network'), { cause: error });
      setBanner(assistantError.code === 'cancelled' ? 'warning' : 'error', assistantError.message);
    } finally {
      if (runtime.queue.verificationGate && !runtime.queue.verificationGate.settled) {
        runtime.queue.verificationGate.cancel(new AssistantError('cancelled', errorMessage('cancelled')));
      }
      runtime.queue.verificationGate = null;
      runtime.queue.awaitingVerification = null;
      runtime.queue.running = false;
      runtime.queue.paused = false;
      runtime.queue.activeRequest = null;
      runtime.queue.activeDownload = null;
      runtime.queue.currentItemId = '';
      runtime.multiDay.running = false;
      runtime.multiDay.currentDate = '';
      runtime.scanAbortController = null;
      updateScanProgress('');
      scheduleRender();
    }
  }

  function toggleQueuePause() {
    if (!runtime.queue.running || runtime.queue.awaitingVerification) return;
    runtime.queue.paused = !runtime.queue.paused;
    setBanner('info', runtime.queue.paused ? '队列已暂停；当前网络操作会完成，下一项不会开始。' : '队列已继续。');
    scheduleRender();
  }

  function cancelQueue() {
    if (!runtime.queue.running) return;
    runtime.queue.cancelled = true;
    if (runtime.queue.verificationGate && !runtime.queue.verificationGate.settled) {
      runtime.queue.verificationGate.cancel(new AssistantError('cancelled', errorMessage('cancelled')));
    }
    try {
      if (runtime.scanAbortController) runtime.scanAbortController.abort();
    } catch (_error) {
      // The queue flag still prevents later work from starting.
    }
    try {
      if (runtime.queue.activeRequest && typeof runtime.queue.activeRequest.abort === 'function') {
        runtime.queue.activeRequest.abort();
      }
    } catch (_error) {
      // State still prevents later items from starting.
    }
    try {
      if (runtime.queue.activeDownload && typeof runtime.queue.activeDownload.abort === 'function') {
        runtime.queue.activeDownload.abort();
      }
    } catch (_error) {
      // State still prevents later items from starting.
    }
    setBanner('warning', '正在取消当前任务，不会开始后续项目。');
  }

  function typeLabel(type) {
    return ({ issue: '整期', layout: '版面', article: '文章', unknown: '未分类' })[type] || '未分类';
  }

  function manualItemAction(item) {
    const candidate = item || {};
    if (typeof candidate.manualBlobUrl === 'string' && candidate.manualBlobUrl.startsWith('blob:')) {
      return {
        kind: 'save',
        href: candidate.manualBlobUrl,
        download: candidate.filename || buildFilename(candidate)
      };
    }
    const originalUrl = candidate.manualUrl || candidate.articleUrl || candidate.downloadUrl || '';
    if (!originalUrl || !isAllowedCnkiUrl(originalUrl)) return null;
    return { kind: 'open', href: originalUrl, download: '' };
  }

  function multiDayItemActionDescriptors(item, context) {
    const candidate = item || {};
    const state = context || {};
    const actions = [];
    const hasDownloadSource = Boolean(candidate.articleUrl || candidate.downloadUrl);
    const canRefreshSource = Boolean(
      candidate.id &&
      candidate.date &&
      ['error', 'manual', 'cancelled', 'retry_wait', 'pending', 'ready'].includes(candidate.status)
    );
    const isComplete = ['done', 'manual_done'].includes(candidate.status) || Boolean(candidate.manualBlobUrl);
    if ((hasDownloadSource || canRefreshSource) && !isComplete) {
      actions.push({
        kind: 'download',
        action: 'multi-single',
        label: ['error', 'manual', 'cancelled'].includes(candidate.status) ? '重试本项' : '下载本项',
        disabled: Boolean(state.queueRunning),
        jobDate: String(state.jobDate || ''),
        itemId: String(candidate.id || '')
      });
    }

    const waiting = state.awaitingVerification;
    const canResume = Boolean(
      waiting &&
      waiting.date === state.jobDate &&
      Number.isInteger(state.itemIndex) &&
      Number.isInteger(waiting.itemIndex) &&
      state.itemIndex >= waiting.itemIndex &&
      !isComplete
    );
    if (canResume) {
      actions.push({
        kind: 'resume',
        action: 'resume-from-item',
        label: state.itemIndex === waiting.itemIndex ? '重试本篇并继续' : '从此篇继续',
        disabled: false,
        jobDate: String(state.jobDate || ''),
        itemId: String(candidate.id || '')
      });
    }
    return actions;
  }

  function compactResultItem(item) {
    const source = item || {};
    const snapshot = {};
    const fields = [
      'id',
      'sourceId',
      'type',
      'date',
      'newspaper',
      'title',
      'author',
      'pageNo',
      'column',
      'status',
      'message',
      'filename',
      'articleUrl',
      'manualUrl',
      'manualBlobUrl'
    ];
    for (const field of fields) {
      if (
        field === 'manualUrl' &&
        source.downloadUrl &&
        canonicalDownloadKey(source.manualUrl) === canonicalDownloadKey(source.downloadUrl)
      ) continue;
      if (source[field] !== undefined && source[field] !== '') snapshot[field] = source[field];
    }
    return snapshot;
  }

  function dateJobIsExpanded(jobDate, currentDate, expandedDates, verificationDate) {
    const date = String(jobDate || '');
    if (!date) return false;
    return (
      date === String(currentDate || '') ||
      date === String(verificationDate || '') ||
      Boolean(expandedDates && typeof expandedDates.has === 'function' && expandedDates.has(date))
    );
  }

  function groupDatesByMonth(descriptors) {
    const groups = new Map();
    const sorted = [...(descriptors || [])].sort((left, right) => left.date.localeCompare(right.date));
    for (const descriptor of sorted) {
      const month = descriptor.month || String(descriptor.date || '').slice(0, 7);
      if (!/^\d{4}-\d{2}$/u.test(month)) continue;
      if (!groups.has(month)) groups.set(month, []);
      groups.get(month).push(descriptor);
    }
    return [...groups.entries()].map(([month, dates]) => ({
      month,
      dates,
      selectedCount: dates.filter((entry) => entry.selected).length,
      total: dates.length
    }));
  }

  function buildMultiDaySummary(multiDay, dateJobs) {
    const state = multiDay || {};
    const jobs = dateJobs || [];
    const availableDates = Number(state.availableDates || 0);
    const selectedDates = Number(state.selectedDates || 0);
    const completedDates = jobs.filter((job) => ['done', 'empty'].includes(job.status)).length;
    const failedDates = jobs.filter((job) => job.status === 'error').length;
    const articleCompleted = jobs.reduce((total, job) => total + Number(job.completed || 0), 0);
    const articleFailed = jobs.reduce((total, job) => total + Number(job.failed || 0), 0);
    const articleManual = jobs.reduce((total, job) => total + Number(job.manual || 0), 0);
    const articleManualDone = jobs.reduce((total, job) => total + Number(job.manualDone || 0), 0);
    const warning = selectedDates > MULTI_DAY_WARNING_DATES
      ? `已选择 ${selectedDates} 个出版日，任务可能持续较长时间；请保持页面和知网会话可用。`
      : '';
    const text = jobs.length
      ? `日期 ${completedDates}/${jobs.length} · 当前 ${state.currentDate || '等待中'} · 文章完成 ${articleCompleted} · 手动完成 ${articleManualDone} · 失败 ${articleFailed} · 需手动 ${articleManual}`
      : `已选 ${selectedDates}/${availableDates} 个出版日`;
    return {
      availableDates,
      selectedDates,
      totalDates: jobs.length,
      completedDates,
      failedDates,
      articleCompleted,
      articleFailed,
      articleManual,
      articleManualDone,
      warning,
      text
    };
  }

  function statusLabel(status) {
    return ({
      pending: '待解析',
      ready: '就绪',
      resolving: '解析中',
      downloading: '下载中',
      saving: '保存中',
      retry_wait: '等待重试',
      verification: '等待验证',
      scanning: '扫描中',
      empty: '无文章',
      done: '已完成',
      error: '失败',
      manual: '需手动',
      manual_done: '已手动处理',
      cancelled: '已取消'
    })[status] || status || '待处理';
  }

  function createElement(tagName, properties, children) {
    const element = document.createElement(tagName);
    for (const [name, value] of Object.entries(properties || {})) {
      if (name === 'className') element.className = value;
      else if (name === 'text') element.textContent = value;
      else if (name === 'dataset') Object.assign(element.dataset, value);
      else if (name === 'checked') element.checked = Boolean(value);
      else if (name === 'disabled') element.disabled = Boolean(value);
      else if (name === 'href') element.href = value;
      else if (name === 'download') element.download = value;
      else element.setAttribute(name, value);
    }
    for (const child of children || []) {
      if (child) element.append(child);
    }
    return element;
  }

  function renderItemList() {
    const list = runtime.shadow && runtime.shadow.getElementById('item-list');
    if (!list) return;
    list.textContent = '';

    if (!runtime.items.length) {
      list.append(createElement('div', {
        className: 'empty',
        text: '尚未扫描。进入报纸的具体日期页面后点击“扫描本日”。'
      }));
      return;
    }

    runtime.items.forEach((item, index) => {
      const checkbox = createElement('input', {
        type: 'checkbox',
        checked: item.selected,
        disabled: runtime.queue.running || item.status === 'done' || Boolean(item.manualBlobUrl) || (!item.articleUrl && !item.downloadUrl),
        'aria-label': `选择 ${item.title}`,
        dataset: { action: 'select-item', itemId: item.id }
      });
      const badge = createElement('span', { className: `badge type-${item.type}`, text: typeLabel(item.type) });
      const status = createElement('span', { className: `status status-${item.status}`, text: statusLabel(item.status) });
      const title = createElement('div', { className: 'item-title', text: item.title || '无标题' });
      const metadataParts = [
        item.pageNo ? `版号 ${item.pageNo}` : '',
        item.author || '',
        item.column ? `栏目 ${item.column}` : ''
      ].filter(Boolean);
      const metadata = createElement('div', { className: 'item-meta', text: metadataParts.join(' · ') || '无附加字段' });
      const message = createElement('div', { className: 'item-message', text: item.message || '' });
      const progress = createElement('div', { className: 'progress' }, [
        createElement('span', { style: `width:${Math.max(0, Math.min(100, item.progress || 0))}%` })
      ]);
      const actions = createElement('div', { className: 'item-actions' });
      if (item.articleUrl || item.manualUrl) {
        const originalUrl = item.articleUrl || item.manualUrl;
        actions.append(createElement('a', {
          className: 'link-button',
          text: '打开原页',
          href: originalUrl,
          target: '_blank',
          rel: 'noopener noreferrer'
        }));
      }
      if (item.manualBlobUrl) {
        actions.append(createElement('a', {
          className: 'button primary',
          text: '保存已验证文件',
          href: item.manualBlobUrl,
          download: item.filename || buildFilename(item)
        }));
      } else if (!runtime.queue.running && item.status !== 'done' && (item.articleUrl || item.downloadUrl)) {
        actions.append(createElement('button', {
          className: 'button secondary',
          text: ['error', 'cancelled'].includes(item.status) ? '重试本项' : '下载本项',
          type: 'button',
          dataset: { action: 'single', itemId: item.id }
        }));
      }

      const top = createElement('div', { className: 'item-top' }, [
        checkbox,
        createElement('span', { className: 'sequence', text: String(index + 1) }),
        badge,
        status
      ]);
      const card = createElement('article', { className: `item status-card-${item.status}` }, [
        top,
        title,
        metadata,
        message,
        progress,
        actions
      ]);
      list.append(card);
    });
  }

  function renderMultiDayList() {
    const list = runtime.shadow && runtime.shadow.getElementById('date-list');
    if (!list) return;
    list.textContent = '';
    const selectedDates = runtime.dateCatalog.filter((entry) => entry.selected).length;
    const summary = buildMultiDaySummary({
      ...runtime.multiDay,
      availableDates: runtime.dateCatalog.length,
      selectedDates
    }, runtime.dateJobs);

    if (summary.warning) {
      list.append(createElement('div', { className: 'date-warning', text: summary.warning }));
    }

    if (!runtime.dateCatalog.length) {
      list.append(createElement('div', {
        className: 'empty',
        text: '选择起止日期后点击“读取可用日期”。助手会读取知网页面实际提供的出版日，不会猜测日期参数。'
      }));
      return;
    }

    for (const group of groupDatesByMonth(runtime.dateCatalog)) {
      const monthActions = createElement('div', { className: 'month-actions' }, [
        createElement('button', {
          className: 'mini-button',
          text: '本月全选',
          type: 'button',
          disabled: runtime.queue.running || runtime.multiDay.discovering,
          dataset: { action: 'select-month', month: group.month }
        }),
        createElement('button', {
          className: 'mini-button',
          text: '本月全不选',
          type: 'button',
          disabled: runtime.queue.running || runtime.multiDay.discovering,
          dataset: { action: 'unselect-month', month: group.month }
        })
      ]);
      const dates = createElement('div', { className: 'date-options' });
      for (const descriptor of group.dates) {
        dates.append(createElement('label', { className: 'date-option' }, [
          createElement('input', {
            type: 'checkbox',
            checked: descriptor.selected,
            disabled: runtime.queue.running || runtime.multiDay.discovering,
            dataset: { action: 'select-date', date: descriptor.date }
          }),
          createElement('span', { text: descriptor.date.slice(8, 10) })
        ]));
      }
      list.append(createElement('section', { className: 'date-group' }, [
        createElement('div', { className: 'date-group-header' }, [
          createElement('strong', { text: `${group.month}（${group.selectedCount}/${group.total}）` }),
          monthActions
        ]),
        dates
      ]));
    }

    if (runtime.dateJobs.length) {
      const jobs = createElement('div', { className: 'date-jobs' }, [
        createElement('h3', { text: '日期任务进度' })
      ]);
      for (const job of runtime.dateJobs) {
        const verificationDate = runtime.queue.awaitingVerification && runtime.queue.awaitingVerification.date;
        const isExpanded = dateJobIsExpanded(job.date, runtime.multiDay.currentDate, runtime.expandedDates, verificationDate);
        const details = createElement('details', {
          className: `date-job date-job-${job.status}`,
          ...(isExpanded ? { open: '' } : {})
        });
        details.append(createElement('summary', {
          dataset: { action: 'toggle-date-job', jobDate: job.date }
        }, [
          createElement('strong', { text: job.date }),
          createElement('span', {
            className: `status status-${job.status}`,
            text: `${statusLabel(job.status)} · 成功 ${job.completed || 0} · 手动完成 ${job.manualDone || 0} · 失败 ${job.failed || 0} · 需手动 ${job.manual || 0}`
          })
        ]));
        if (job.message) details.append(createElement('div', { className: 'job-message', text: job.message }));
        if (isExpanded && job.items && job.items.length) {
          const articleProgress = createElement('div', { className: 'job-articles' });
          for (const [itemIndex, item] of job.items.entries()) {
            const children = [
              createElement('span', { className: `status status-${item.status}`, text: statusLabel(item.status) }),
              createElement('strong', { text: item.title || '无标题' }),
              createElement('small', { text: item.message || '' })
            ];
            const manualAction = manualItemAction(item);
            if (manualAction) {
              children.push(createElement('a', {
                className: manualAction.kind === 'save' ? 'button primary job-action' : 'link-button job-action',
                text: manualAction.kind === 'save' ? '保存已验证文件' : '打开原页',
                href: manualAction.href,
                ...(manualAction.download ? { download: manualAction.download } : {}),
                ...(manualAction.kind === 'open' ? { target: '_blank', rel: 'noopener noreferrer' } : {})
              }));
            }
            for (const action of multiDayItemActionDescriptors(item, {
              jobDate: job.date,
              itemIndex,
              queueRunning: runtime.queue.running,
              awaitingVerification: runtime.queue.awaitingVerification
            })) {
              children.push(createElement('button', {
                className: action.kind === 'resume' ? 'button primary job-action' : 'button secondary job-action',
                text: action.label,
                type: 'button',
                disabled: action.disabled,
                dataset: {
                  action: action.action,
                  jobDate: action.jobDate,
                  itemId: action.itemId
                },
                ...(action.disabled ? { title: '自动队列运行期间不能并发下载本项' } : {})
              }));
            }
            articleProgress.append(createElement('div', { className: 'job-article' }, children));
          }
          details.append(articleProgress);
        }
        jobs.append(details);
      }
      list.append(jobs);
    }
  }

  function transitionModeState(state, nextMode, currentPageContext) {
    if (!state || !['single', 'multi'].includes(nextMode) || state.mode === nextMode) return state;
    if (nextMode === 'multi') {
      state.singleDay = {
        items: [...(state.items || [])],
        context: state.context || null,
        stale: Boolean(state.stale)
      };
      state.items = [];
      state.stale = false;
      state.mode = 'multi';
      return state;
    }

    const saved = state.singleDay || { items: [], context: null, stale: false };
    state.items = [...(saved.items || [])];
    state.context = saved.context || currentPageContext || null;
    state.stale = Boolean(
      saved.stale ||
      (
        state.items.length &&
        state.context &&
        !pageContextMatches(state.context, currentPageContext)
      )
    );
    state.mode = 'single';
    return state;
  }

  function setMode(mode) {
    if (!['single', 'multi'].includes(mode)) return;
    if (runtime.queue.running || runtime.scanning || runtime.multiDay.discovering) return;
    runtime.banner = null;
    const currentPage = detectPageContext(document);
    transitionModeState(runtime, mode, currentPage);
    if (mode === 'multi') {
      runtime.stale = Boolean(
        runtime.paperContext &&
        runtime.dateCatalog.length &&
        !paperContextMatches(runtime.paperContext, buildPaperContext(document, currentPage))
      );
    }
    if (runtime.stale) runtime.banner = { kind: 'warning', message: errorMessage('stale') };
    scheduleRender();
  }

  function selectAvailableDateEntries(selected, month) {
    if (runtime.queue.running || runtime.multiDay.discovering) return;
    for (const descriptor of runtime.dateCatalog) {
      if (month && descriptor.month !== month) continue;
      descriptor.selected = Boolean(selected);
    }
    runtime.dateJobs = [];
    runtime.expandedDates.clear();
    runtime.multiDay.result = null;
    scheduleRender();
  }

  async function discoverMultiDayDates() {
    if (runtime.queue.running || runtime.scanning || runtime.multiDay.discovering) return;
    const overlay = detectVisibleAccessOverlay(document);
    if (overlay) {
      setBanner('error', accessMessage(overlay));
      return;
    }
    let range;
    try {
      range = normalizeDateRange(runtime.multiDay.startDate, runtime.multiDay.endDate, MAX_RANGE_DAYS);
    } catch (error) {
      setBanner('error', error.message || '日期范围无效。');
      return;
    }
    const pageContext = detectPageContext(document);
    const paperContext = buildPaperContext(document, pageContext);
    if (pageContext.pageKind !== 'date' || !paperContext.classid || !paperContext.py || !paperContext.pname) {
      setBanner('warning', '请先进入一份报纸的日期浏览页。');
      return;
    }

    runtime.multiDay.discovering = true;
    runtime.scanAbortController = new AbortController();
    runtime.paperContext = paperContext;
    runtime.context = pageContext;
    runtime.dateCatalog = [];
    runtime.dateJobs = [];
    runtime.expandedDates.clear();
    runtime.multiDay.result = null;
    runtime.stale = false;
    setBanner('info', '正在读取范围内的实际出版日期…');
    updateScanProgress('读取知网出版日期树…');
    scheduleRender();
    try {
      const dates = await discoverAvailableDates(paperContext, range, runtime.scanAbortController.signal);
      const currentPaper = buildPaperContext(document, detectPageContext(document));
      if (!paperContextMatches(paperContext, currentPaper)) {
        throw new AssistantError('stale', '读取日期期间报纸已经变化，请重新读取。', { stopQueue: true });
      }
      runtime.dateCatalog = dates;
      if (dates.length) {
        setBanner(
          dates.length > MULTI_DAY_WARNING_DATES ? 'warning' : 'success',
          `已读取 ${dates.length} 个实际出版日，默认全部选中；可按月份或日期取消。`
        );
      } else {
        setBanner('warning', '所选范围内没有发现知网页面提供的出版日期。');
      }
    } catch (error) {
      const assistantError = error instanceof AssistantError
        ? error
        : new AssistantError('network', errorMessage('network'), { cause: error });
      if (runtime.stale) setBanner('error', '当前报纸已经变化，请重新读取可用日期。');
      else setBanner(assistantError.code === 'cancelled' ? 'warning' : 'error', assistantError.message);
    } finally {
      runtime.multiDay.discovering = false;
      runtime.scanAbortController = null;
      updateScanProgress('');
      scheduleRender();
    }
  }

  function updateSettingsInputs() {
    if (!runtime.shadow) return;
    const interval = runtime.shadow.getElementById('setting-interval');
    const retries = runtime.shadow.getElementById('setting-retries');
    const allPages = runtime.shadow.getElementById('setting-all-pages');
    const saveAs = runtime.shadow.getElementById('setting-save-as');
    if (interval && runtime.shadow.activeElement !== interval) interval.value = String(runtime.settings.intervalMs / 1000);
    if (retries && runtime.shadow.activeElement !== retries) retries.value = String(runtime.settings.retries);
    if (allPages) allPages.checked = runtime.settings.scanAllPages;
    if (saveAs) saveAs.checked = runtime.settings.saveAs;
  }

  function render() {
    runtime.renderPending = false;
    if (!runtime.shadow) return;

    const launcher = runtime.shadow.getElementById('launcher');
    const panel = runtime.shadow.getElementById('panel');
    const banner = runtime.shadow.getElementById('banner');
    const context = runtime.shadow.getElementById('context');
    const summary = runtime.shadow.getElementById('summary');
    const scanStatus = runtime.shadow.getElementById('scan-status');
    const scanButton = runtime.shadow.getElementById('scan');
    const downloadButton = runtime.shadow.getElementById('download-selected');
    const pauseButton = runtime.shadow.getElementById('pause');
    const verificationButton = runtime.shadow.getElementById('resume-verification');
    const cancelButton = runtime.shadow.getElementById('cancel');
    const selectAllButton = runtime.shadow.getElementById('select-all');
    const selectNoneButton = runtime.shadow.getElementById('select-none');
    const clearButton = runtime.shadow.getElementById('clear');
    const modeSingleButton = runtime.shadow.getElementById('mode-single');
    const modeMultiButton = runtime.shadow.getElementById('mode-multi');
    const multiRange = runtime.shadow.getElementById('multi-range');
    const startInput = runtime.shadow.getElementById('multi-start');
    const endInput = runtime.shadow.getElementById('multi-end');
    const allPagesLabel = runtime.shadow.getElementById('setting-all-pages-label');
    const itemList = runtime.shadow.getElementById('item-list');
    const dateList = runtime.shadow.getElementById('date-list');
    const selected = runtime.items.filter((item) => item.selected).length;
    const done = runtime.items.filter((item) => item.status === 'done').length;
    const failed = runtime.items.filter((item) => ['error', 'manual'].includes(item.status)).length;

    const selectedDates = runtime.dateCatalog.filter((entry) => entry.selected).length;
    launcher.textContent = runtime.mode === 'multi' && runtime.dateCatalog.length
      ? `${APP_LABEL} ${selectedDates}日`
      : (runtime.items.length ? `${APP_LABEL} ${selected}/${runtime.items.length}` : APP_LABEL);
    launcher.setAttribute('aria-expanded', String(runtime.panelOpen));
    panel.hidden = !runtime.panelOpen;

    banner.hidden = !runtime.banner;
    banner.className = runtime.banner ? `banner ${runtime.banner.kind}` : 'banner';
    banner.textContent = runtime.banner ? runtime.banner.message : '';
    if (runtime.mode === 'multi') {
      const paperName = (runtime.paperContext && runtime.paperContext.pname) || (runtime.context && runtime.context.newspaper);
      context.textContent = paperName || '尚未识别报纸日期页';
      summary.textContent = buildMultiDaySummary({
        ...runtime.multiDay,
        availableDates: runtime.dateCatalog.length,
        selectedDates
      }, runtime.dateJobs).text;
    } else {
      context.textContent = runtime.context && (runtime.context.newspaper || runtime.context.date)
        ? `${runtime.context.newspaper || '未知报纸'} · ${runtime.context.date || '未识别日期'}`
        : '尚未识别报纸日期页';
      summary.textContent = `共 ${runtime.items.length} 项 · 已选 ${selected} · 完成 ${done} · 失败/手动 ${failed}`;
    }
    scanStatus.textContent = runtime.scanMessage || (runtime.stale ? errorMessage('stale') : '');

    const busy = runtime.scanning || runtime.queue.running || runtime.multiDay.discovering;
    modeSingleButton.disabled = busy;
    modeMultiButton.disabled = busy;
    modeSingleButton.classList.toggle('active', runtime.mode === 'single');
    modeMultiButton.classList.toggle('active', runtime.mode === 'multi');
    multiRange.hidden = runtime.mode !== 'multi';
    itemList.hidden = runtime.mode !== 'single';
    dateList.hidden = runtime.mode !== 'multi';
    allPagesLabel.hidden = runtime.mode !== 'single';
    if (startInput && runtime.shadow.activeElement !== startInput) startInput.value = runtime.multiDay.startDate;
    if (endInput && runtime.shadow.activeElement !== endInput) endInput.value = runtime.multiDay.endDate;
    startInput.disabled = busy;
    endInput.disabled = busy;

    scanButton.disabled = busy;
    scanButton.textContent = runtime.mode === 'multi'
      ? (runtime.multiDay.discovering ? '读取中…' : '读取可用日期')
      : (runtime.scanning ? '扫描中…' : '扫描本日');
    downloadButton.textContent = runtime.mode === 'multi' ? '开始多日下载' : '下载已选';
    downloadButton.disabled = runtime.mode === 'multi'
      ? (busy || selectedDates === 0 || runtime.stale)
      : (busy || selected === 0 || runtime.stale);
    const awaitingVerification = Boolean(runtime.queue.awaitingVerification);
    pauseButton.disabled = !runtime.queue.running || awaitingVerification;
    pauseButton.textContent = runtime.queue.paused ? '继续' : '暂停';
    verificationButton.hidden = !awaitingVerification;
    verificationButton.disabled = !awaitingVerification;
    cancelButton.disabled = !runtime.queue.running && !runtime.scanning && !runtime.multiDay.discovering;
    selectAllButton.disabled = busy || (runtime.mode === 'multi' ? !runtime.dateCatalog.length : !runtime.items.length);
    selectNoneButton.disabled = selectAllButton.disabled;
    clearButton.disabled = busy || (runtime.mode === 'multi'
      ? (!runtime.dateCatalog.length && !runtime.dateJobs.length)
      : !runtime.items.length);

    updateSettingsInputs();
    renderItemList();
    renderMultiDayList();
  }

  function scheduleRender() {
    if (runtime.renderPending) return;
    runtime.renderPending = true;
    const callback = () => render();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(callback);
    else setTimeout(callback, 0);
  }

  function selectAllItems(selected) {
    for (const item of runtime.items) {
      if (item.status === 'done' || item.manualBlobUrl) continue;
      item.selected = Boolean(selected && (item.articleUrl || item.downloadUrl));
    }
    scheduleRender();
  }

  function clearItems() {
    cleanupAllNativeDownloads();
    revokeManualBlobs();
    if (runtime.mode === 'multi') {
      runtime.dateCatalog = [];
      runtime.dateJobs = [];
      runtime.expandedDates.clear();
      runtime.multiDay.currentDate = '';
      runtime.multiDay.result = null;
      runtime.paperContext = null;
      runtime.items = [];
      runtime.stale = false;
      runtime.banner = null;
      runtime.usedNames.clear();
      scheduleRender();
      return;
    }
    runtime.items = [];
    runtime.context = detectPageContext(document);
    runtime.stale = false;
    runtime.banner = null;
    runtime.usedNames.clear();
    scheduleRender();
  }

  function readSettingsFromUi() {
    if (!runtime.shadow) return runtime.settings;
    const seconds = Number(runtime.shadow.getElementById('setting-interval').value);
    const retries = Number(runtime.shadow.getElementById('setting-retries').value);
    return saveSettings({
      intervalMs: seconds * 1000,
      retries,
      scanAllPages: runtime.shadow.getElementById('setting-all-pages').checked,
      saveAs: runtime.shadow.getElementById('setting-save-as').checked
    });
  }

  function handleUiClick(event) {
    const target = event.target && event.target.closest ? event.target.closest('[data-action]') : null;
    if (!target) return;
    const action = target.dataset.action;
    if (action === 'toggle' || action === 'open') runtime.panelOpen = !runtime.panelOpen;
    else if (action === 'close') runtime.panelOpen = false;
    else if (action === 'mode-single') setMode('single');
    else if (action === 'mode-multi') setMode('multi');
    else if (action === 'toggle-date-job') {
      event.preventDefault();
      const date = target.dataset.jobDate;
      if (runtime.expandedDates.has(date)) runtime.expandedDates.delete(date);
      else runtime.expandedDates.add(date);
    }
    else if (action === 'scan') {
      readSettingsFromUi();
      if (runtime.mode === 'multi') void discoverMultiDayDates();
      else void scanSelectedDate();
    } else if (action === 'select-all') {
      if (runtime.mode === 'multi') selectAvailableDateEntries(true);
      else selectAllItems(true);
    } else if (action === 'select-none') {
      if (runtime.mode === 'multi') selectAvailableDateEntries(false);
      else selectAllItems(false);
    }
    else if (action === 'select-month') selectAvailableDateEntries(true, target.dataset.month);
    else if (action === 'unselect-month') selectAvailableDateEntries(false, target.dataset.month);
    else if (action === 'download-selected') {
      readSettingsFromUi();
      if (runtime.mode === 'multi') void runMultiDayQueue();
      else void runQueue();
    } else if (action === 'pause') toggleQueuePause();
    else if (action === 'resume-verification') resumeAfterVerification({ type: 'retry-current' });
    else if (action === 'resume-from-item') resumeAfterVerification({
      type: 'resume-from-item',
      itemId: target.dataset.itemId,
      jobDate: target.dataset.jobDate
    });
    else if (action === 'cancel') {
      if (runtime.scanning || runtime.multiDay.discovering) cancelScan();
      if (runtime.queue.running) cancelQueue();
    } else if (action === 'single') {
      readSettingsFromUi();
      void runQueue([target.dataset.itemId]);
    } else if (action === 'multi-single') {
      readSettingsFromUi();
      void runMultiDayItem(target.dataset.jobDate, target.dataset.itemId);
    } else if (action === 'clear') clearItems();
    scheduleRender();
  }

  function handleUiChange(event) {
    const target = event.target;
    if (!target) return;
    if (target.dataset && target.dataset.action === 'select-item') {
      const item = runtime.items.find((candidate) => candidate.id === target.dataset.itemId);
      if (item) item.selected = Boolean(target.checked);
      scheduleRender();
      return;
    }
    if (target.dataset && target.dataset.action === 'select-date') {
      const descriptor = runtime.dateCatalog.find((entry) => entry.date === target.dataset.date);
      if (descriptor && !runtime.queue.running) descriptor.selected = Boolean(target.checked);
      runtime.dateJobs = [];
      runtime.expandedDates.clear();
      runtime.multiDay.result = null;
      scheduleRender();
      return;
    }
    if (target.id === 'multi-start' || target.id === 'multi-end') {
      if (runtime.queue.running || runtime.multiDay.discovering) return;
      if (target.id === 'multi-start') runtime.multiDay.startDate = target.value;
      else runtime.multiDay.endDate = target.value;
      runtime.dateCatalog = [];
      runtime.dateJobs = [];
      runtime.expandedDates.clear();
      runtime.multiDay.result = null;
      runtime.paperContext = null;
      runtime.stale = false;
      scheduleRender();
      return;
    }
    if (target.matches && target.matches('.setting')) {
      readSettingsFromUi();
      scheduleRender();
    }
  }

  function injectUi() {
    if (document.getElementById(APP_ID)) return;
    const host = document.createElement('div');
    host.id = APP_ID;
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; color: #172033; }
        * { box-sizing: border-box; }
        button, input { font: inherit; }
        [hidden] { display: none !important; }
        #launcher { position: fixed; z-index: 2147483600; right: 22px; bottom: 28px; border: 0; border-radius: 999px; padding: 11px 18px; color: #fff; background: #1769aa; box-shadow: 0 8px 26px rgba(0,0,0,.24); cursor: pointer; font-size: 14px; font-weight: 650; }
        #launcher:hover { background: #12578e; }
        #panel { position: fixed; z-index: 2147483601; top: 12px; right: 12px; bottom: 12px; width: min(720px, calc(100vw - 24px)); background: #f6f8fb; border: 1px solid #d9e0ea; border-radius: 14px; box-shadow: 0 18px 60px rgba(0,0,0,.30); overflow: hidden; }
        #panel[hidden] { display: none; }
        .panel-grid { height: 100%; display: grid; grid-template-rows: auto auto auto 1fr; }
        header { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 15px 18px; color: #fff; background: #17324d; }
        header h2 { margin: 0; font-size: 17px; }
        header p { margin: 3px 0 0; color: #cfdae5; font-size: 12px; }
        .icon-button { width: 32px; height: 32px; border: 1px solid rgba(255,255,255,.35); border-radius: 8px; color: #fff; background: transparent; cursor: pointer; font-size: 21px; }
        .banner { margin: 12px 14px 0; padding: 10px 12px; border-radius: 8px; font-size: 13px; line-height: 1.55; border: 1px solid; }
        .banner.info { color: #174b7a; background: #eaf4ff; border-color: #badcff; }
        .banner.success { color: #166534; background: #ecfdf3; border-color: #bbf7d0; }
        .banner.warning { color: #854d0e; background: #fffbeb; border-color: #fde68a; }
        .banner.error { color: #991b1b; background: #fff1f2; border-color: #fecdd3; }
        .context-row { display: flex; justify-content: space-between; gap: 10px; padding: 11px 16px 0; font-size: 12px; color: #5d6b7c; }
        .mode-switch { display: inline-flex; gap: 0; margin: 10px 14px 0; padding: 3px; border: 1px solid #cbd5e1; border-radius: 8px; background: #e8eef5; }
        .mode-button { min-width: 68px; padding: 6px 12px; border: 0; border-radius: 6px; color: #435267; background: transparent; cursor: pointer; font-size: 12px; }
        .mode-button.active { color: #fff; background: #1769aa; }
        .mode-button:disabled { opacity: .55; cursor: not-allowed; }
        .multi-range { display: flex; flex-wrap: wrap; align-items: end; gap: 9px 12px; margin: 10px 14px 0; padding: 10px 12px; border: 1px solid #c9d7e8; border-radius: 9px; background: #eef6ff; }
        .multi-range label { display: grid; gap: 4px; color: #526276; font-size: 11px; }
        .multi-range input[type="date"] { min-width: 145px; padding: 5px 7px; border: 1px solid #b8c7d8; border-radius: 6px; background: #fff; }
        .settings { display: flex; flex-wrap: wrap; align-items: center; gap: 9px 14px; margin: 10px 14px; padding: 10px 12px; border: 1px solid #d9e0ea; border-radius: 9px; background: #fff; font-size: 12px; }
        .settings label { display: inline-flex; gap: 6px; align-items: center; }
        .settings input[type="number"] { width: 58px; padding: 4px 6px; border: 1px solid #cbd5e1; border-radius: 5px; }
        .toolbar { display: flex; flex-wrap: wrap; gap: 7px; padding: 0 14px 10px; border-bottom: 1px solid #d9e0ea; }
        .button, .link-button { display: inline-flex; align-items: center; justify-content: center; min-height: 30px; padding: 5px 10px; border-radius: 6px; border: 1px solid #b9c5d3; color: #26374a; background: #fff; text-decoration: none; cursor: pointer; font-size: 12px; }
        .button.primary { color: #fff; border-color: #1769aa; background: #1769aa; }
        .button.danger { color: #a11b1b; border-color: #efb5b5; background: #fff7f7; }
        .button:disabled { opacity: .46; cursor: not-allowed; }
        #scan-status { min-height: 18px; padding: 0 15px 8px; color: #9a5a00; font-size: 12px; }
        #content-area { min-height: 0; overflow: hidden; }
        #item-list, #date-list { height: 100%; min-height: 0; overflow: auto; padding: 10px 14px 18px; }
        .empty { padding: 38px 20px; color: #69788a; text-align: center; border: 1px dashed #c5cfdb; border-radius: 10px; background: #fff; }
        .date-warning { margin-bottom: 9px; padding: 9px 11px; color: #854d0e; border: 1px solid #fde68a; border-radius: 8px; background: #fffbeb; font-size: 12px; line-height: 1.5; }
        .date-group { margin-bottom: 9px; padding: 10px 11px; border: 1px solid #d9e0ea; border-radius: 9px; background: #fff; }
        .date-group-header { display: flex; align-items: center; justify-content: space-between; gap: 10px; color: #26374a; font-size: 12px; }
        .month-actions { display: flex; flex-wrap: wrap; gap: 5px; }
        .mini-button { padding: 3px 7px; border: 1px solid #c3cfdb; border-radius: 5px; color: #425268; background: #f8fafc; cursor: pointer; font-size: 10px; }
        .mini-button:disabled { opacity: .48; cursor: not-allowed; }
        .date-options { display: grid; grid-template-columns: repeat(auto-fill, minmax(66px, 1fr)); gap: 6px; margin-top: 9px; }
        .date-option { display: inline-flex; align-items: center; gap: 6px; padding: 5px 7px; border: 1px solid #d9e2ec; border-radius: 6px; color: #34465b; background: #f8fafc; font-size: 11px; }
        .date-jobs { margin-top: 13px; }
        .date-jobs h3 { margin: 0 0 8px; color: #334155; font-size: 13px; }
        .date-job { margin-bottom: 8px; padding: 8px 10px; border: 1px solid #d9e0ea; border-radius: 8px; background: #fff; }
        .date-job summary { display: flex; align-items: center; gap: 8px; cursor: pointer; color: #26374a; font-size: 12px; }
        .job-message { margin-top: 7px; color: #5f6e80; font-size: 11px; }
        .job-articles { display: grid; gap: 6px; margin-top: 8px; }
        .job-article { display: grid; grid-template-columns: auto 1fr; align-items: start; gap: 4px 7px; padding: 7px; border-radius: 6px; background: #f8fafc; font-size: 11px; }
        .job-article .status { margin-left: 0; }
        .job-article small { grid-column: 2; color: #667487; line-height: 1.4; }
        .job-article .job-action { grid-column: 2; justify-self: start; }
        .item { margin-bottom: 9px; padding: 11px 12px; border: 1px solid #d9e0ea; border-radius: 9px; background: #fff; }
        .item-top { display: flex; align-items: center; gap: 7px; }
        .sequence { color: #718096; min-width: 22px; font-size: 11px; }
        .badge, .status { padding: 2px 7px; border-radius: 999px; font-size: 11px; }
        .badge { color: #174b7a; background: #eaf4ff; }
        .type-issue { color: #7c2d12; background: #ffedd5; }
        .type-layout { color: #5b21b6; background: #ede9fe; }
        .type-article { color: #166534; background: #dcfce7; }
        .status { margin-left: auto; color: #5f6c7b; background: #edf1f5; }
        .status-done { color: #166534; background: #dcfce7; }
        .status-manual_done { color: #155e75; background: #cffafe; }
        .status-error, .status-manual { color: #991b1b; background: #fee2e2; }
        .status-verification { color: #92400e; background: #fef3c7; }
        .status-downloading, .status-resolving, .status-saving { color: #854d0e; background: #fef3c7; }
        .item-title { margin-top: 8px; font-size: 14px; font-weight: 650; line-height: 1.45; word-break: break-word; }
        .item-meta, .item-message { margin-top: 4px; color: #667487; font-size: 11px; line-height: 1.45; word-break: break-word; }
        .item-message { color: #49586a; }
        .progress { height: 4px; margin-top: 8px; overflow: hidden; border-radius: 999px; background: #edf1f5; }
        .progress span { display: block; height: 100%; background: #2b8a3e; transition: width .2s ease; }
        .item-actions { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 8px; }
        @media (max-width: 560px) { #panel { top: 4px; right: 4px; bottom: 4px; width: calc(100vw - 8px); } .context-row { display: block; } .multi-range label { flex: 1 1 130px; } }
      </style>
      <button id="launcher" type="button" data-action="toggle" aria-expanded="false">${APP_LABEL}</button>
      <section id="panel" hidden aria-label="知网报纸 PDF 下载助手">
        <div class="panel-grid">
          <header>
            <div><h2>知网报纸 PDF 下载助手</h2><p>只处理当前会话已获授权、页面明确提供的 PDF</p></div>
            <button class="icon-button" type="button" data-action="close" aria-label="关闭">×</button>
          </header>
          <div id="banner" class="banner" hidden></div>
          <div>
            <div class="context-row"><strong id="context">尚未识别报纸日期页</strong><span id="summary">共 0 项</span></div>
            <div class="mode-switch" role="group" aria-label="下载模式">
              <button id="mode-single" class="mode-button active" type="button" data-action="mode-single">单日</button>
              <button id="mode-multi" class="mode-button" type="button" data-action="mode-multi">多日</button>
            </div>
            <div id="multi-range" class="multi-range" hidden>
              <label>开始日期<input id="multi-start" type="date"></label>
              <label>结束日期<input id="multi-end" type="date"></label>
              <span>可跨月、跨年；单次最多 366 天、120 个实际出版日。</span>
            </div>
            <div class="settings">
              <label>间隔（秒）<input id="setting-interval" class="setting" type="number" min="3" max="60" step="1"></label>
              <label>重试<input id="setting-retries" class="setting" type="number" min="0" max="3" step="1"></label>
              <label id="setting-all-pages-label"><input id="setting-all-pages" class="setting" type="checkbox">扫描本日全部列表页</label>
              <label><input id="setting-save-as" class="setting" type="checkbox">直链 PDF 询问保存位置</label>
            </div>
            <div class="toolbar">
              <button id="scan" class="button primary" type="button" data-action="scan">扫描本日</button>
              <button id="select-all" class="button" type="button" data-action="select-all">全选</button>
              <button id="select-none" class="button" type="button" data-action="select-none">全不选</button>
              <button id="download-selected" class="button primary" type="button" data-action="download-selected">下载已选</button>
              <button id="pause" class="button" type="button" data-action="pause">暂停</button>
              <button id="resume-verification" class="button primary" type="button" data-action="resume-verification" hidden>验证完成，重试并继续</button>
              <button id="cancel" class="button danger" type="button" data-action="cancel">取消</button>
              <button id="clear" class="button" type="button" data-action="clear">清空</button>
            </div>
            <div id="scan-status"></div>
          </div>
          <div id="content-area">
            <div id="date-list" hidden></div>
            <div id="item-list"></div>
          </div>
        </div>
      </section>`;

    shadow.addEventListener('click', handleUiClick);
    shadow.addEventListener('change', handleUiChange);
    document.documentElement.append(host);
    runtime.host = host;
    runtime.shadow = shadow;
    scheduleRender();
  }

  function markStaleIfContextChanged() {
    if (runtime.mode === 'multi') {
      const hasMultiState = runtime.multiDay.discovering || runtime.queue.running || runtime.dateCatalog.length || runtime.dateJobs.length;
      if (!runtime.paperContext || !hasMultiState) return;
      const currentPaper = buildPaperContext(document, detectPageContext(document));
      if (paperContextMatches(runtime.paperContext, currentPaper)) return;
      runtime.stale = true;
      if (runtime.multiDay.discovering && runtime.scanAbortController) runtime.scanAbortController.abort();
      if (runtime.queue.running) {
        runtime.queue.stopReason = '当前报纸已经变化，多日任务已停止。';
        cancelQueue();
      }
      setBanner('error', '当前报纸已经变化，请重新读取可用日期。');
      return;
    }
    if (!runtime.context || !runtime.items.length) return;
    const fingerprint = currentFingerprint();
    if (fingerprint && fingerprint !== runtime.context.fingerprint) {
      runtime.stale = true;
      setBanner('warning', errorMessage('stale'));
    }
  }

  function installPageWatchers() {
    let timer = null;
    const scheduleContextCheck = () => {
      clearTimeout(timer);
      timer = setTimeout(markStaleIfContextChanged, 350);
    };
    const target = document.querySelector('#contentPanel') || document.body;
    if (target && typeof MutationObserver === 'function') {
      runtime.observer = new MutationObserver(scheduleContextCheck);
      runtime.observer.observe(target, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'value'] });
    }
    window.addEventListener('popstate', scheduleContextCheck);
    window.addEventListener('hashchange', scheduleContextCheck);
    window.addEventListener('message', handleNativeDownloadMessage);
    try {
      if (window.onurlchange === null) window.addEventListener('urlchange', scheduleContextCheck);
    } catch (_error) {
      // Tampermonkey versions without urlchange still use DOM/popstate/hashchange.
    }
    window.addEventListener('beforeunload', () => {
      revokeManualBlobs();
      cleanupAllNativeDownloads();
    }, { once: true });
  }

  function init() {
    if (runtime.initialized || typeof document === 'undefined' || typeof window === 'undefined') return;
    runtime.initialized = true;
    if (window.top !== window.self) {
      runNativeDownloadFrame();
      return;
    }
    if (!['navi.cnki.net', 'kns.cnki.net', 'www.cnki.net'].includes(location.hostname.toLowerCase())) return;
    loadSettings();
    const start = () => {
      injectUi();
      installPageWatchers();
      runtime.context = detectPageContext(document);
      const initialDate = parseIsoDate(runtime.context.date)
        ? runtime.context.date
        : new Date().toISOString().slice(0, 10);
      runtime.multiDay.startDate = initialDate;
      runtime.multiDay.endDate = initialDate;
      if (runtime.context.pageKind === 'index') {
        setBanner('info', '请先进入一份报纸并选择具体日期。');
      }
      if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('打开知网报纸 PDF 助手', () => {
          runtime.panelOpen = true;
          scheduleRender();
        });
      }
      scheduleRender();
    };
    if (document.body) start();
    else window.addEventListener('DOMContentLoaded', start, { once: true });
  }

  return {
    init,
    isAllowedCnkiUrl,
    canonicalDownloadKey,
    classifyPdfCandidate,
    looksLikeAccessBlock,
    hasPdfSignature,
    parseRetryAfter,
    computeRetryDelay,
    buildFilename,
    allocateUniqueFilename,
    parseContentDispositionFilename,
    truncateUtf8,
    rowDescriptorToItem,
    directCandidateToItem,
    mergeItems,
    parseResponseHeaders,
    decideResponse,
    parseIsoDate,
    normalizeDateRange,
    normalizeSettings,
    pageContextMatches,
    queueContextMatches,
    buildPaperContext,
    paperContextMatches,
    buildYearGroupRequest,
    buildDateGroupRequest,
    extractAvailableDates,
    selectAvailableDates,
    decideHtmlFormResponse,
    discoverAvailableDates,
    elementLooksHidden,
    responseBodyToArrayBuffer,
    detectPageContext,
    buildDateArticlesRequest,
    scanDateArticles,
    createDateJobs,
    summarizeDateJob,
    createVerificationGate,
    resolveVerificationResumeAction,
    executeMultiDayJobs,
    runMultiDayQueue,
    manualItemAction,
    multiDayItemActionDescriptors,
    resolveMultiDayItemRequest,
    reacquireDateItem,
    compactResultItem,
    dateJobIsExpanded,
    groupDatesByMonth,
    buildMultiDaySummary,
    statusLabel,
    transitionModeState,
    visibilitySnapshotIsVisible,
    isExcludedArticlePdfUrl,
    isOfficialArticleDownloadUrl,
    selectArticlePdfCandidate,
    buildArticleDownloadResolution,
    buildNativeArticleFrameAction,
    buildKnownDownloadResolution,
    decideNativeDownloadMessage,
    classifyNativeDownloadFrame,
    isTrustedNativeDownloadMessage
  };
});

