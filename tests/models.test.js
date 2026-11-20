'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../cnki-newspaper-pdf.user.js');

const pdfBytes = new TextEncoder().encode('%PDF-1.7\nfixture');

test('known date-navigation markers keep a redesigned newspaper page in date-page mode', () => {
  const dateLink = {
    textContent: '2026-11-01',
    getAttribute: (name) => (name === 'value' ? 'signed-date-token' : null)
  };
  const newspaperInput = { value: '人民日报' };
  const root = {
    baseURI: 'https://navi.cnki.net/knavi/detail?p=signed',
    title: '人民日报－中国知网',
    querySelectorAll: () => [],
    querySelector(selector) {
      if (selector === '#yearlist') return { textContent: '2026' };
      if (selector === '.jcDate, #jcDate') return { textContent: '日期列表' };
      if (selector === '.jcDate li.select .active a, #jcDate li.select dd.active a, .jcDate dd.active a') return dateLink;
      if (selector === '#shareChName') return newspaperInput;
      return null;
    }
  };

  const context = core.detectPageContext(root);
  assert.equal(context.pageKind, 'date');
  assert.equal(context.date, '2026-11-01');
  assert.equal(context.newspaper, '人民日报');
});

test('a newspaper table row becomes an article item with explicit printed-page metadata', () => {
  const item = core.rowDescriptorToItem(
    {
      sourceId: 'RMRB202611010014',
      title: '“互联网这一关必须要过”',
      articleUrl: '/kcms2/article/abstract?v=signed',
      author: '徐隽;金歆;',
      pageNo: '001',
      column: ''
    },
    {
      baseUrl: 'https://kns.cnki.net/',
      date: '2026-11-01',
      newspaper: '人民日报'
    }
  );

  assert.equal(item.type, 'article');
  assert.equal(item.pageNo, '001');
  assert.equal(item.date, '2026-11-01');
  assert.equal(item.newspaper, '人民日报');
  assert.equal(item.articleUrl, 'https://kns.cnki.net/kcms2/article/abstract?v=signed');
  assert.equal(item.downloadUrl, '');
  assert.equal(item.status, 'pending');
  assert.equal(item.selected, true);
});

test('articles sharing one printed page are not collapsed into a layout PDF', () => {
  const context = { baseUrl: 'https://kns.cnki.net/', date: '2026-11-01', newspaper: '人民日报' };
  const first = core.rowDescriptorToItem(
    { sourceId: 'A', title: '第一篇', articleUrl: '/a?v=1', pageNo: '001' },
    context
  );
  const second = core.rowDescriptorToItem(
    { sourceId: 'B', title: '第二篇', articleUrl: '/b?v=2', pageNo: '001' },
    context
  );
  const merged = core.mergeItems([first, second]);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map((item) => item.type), ['article', 'article']);
});

test('later explicit PDF evidence enriches the matching article instead of duplicating it', () => {
  const articleUrl = 'https://kns.cnki.net/kcms2/article/abstract?v=signed';
  const pending = core.rowDescriptorToItem(
    { sourceId: 'A', title: '文章', articleUrl, pageNo: '002' },
    { date: '2026-11-01', newspaper: '人民日报' }
  );
  const resolved = core.rowDescriptorToItem(
    {
      sourceId: 'A',
      title: '文章',
      articleUrl,
      pageNo: '002',
      explicitPdfUrl: 'https://kns.cnki.net/download?id=signed#page=1',
      explicitPdfLabel: 'PDF下载'
    },
    { date: '2026-11-01', newspaper: '人民日报' }
  );
  const merged = core.mergeItems([pending, resolved]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].downloadUrl, 'https://kns.cnki.net/download?id=signed#page=1');
  assert.equal(merged[0].type, 'article');
  assert.equal(merged[0].status, 'ready');
});

test('direct PDF links differing only by viewer fragment are deduplicated', () => {
  const base = {
    id: 'one',
    type: 'layout',
    title: '第一版',
    selected: true,
    status: 'ready',
    downloadUrl: 'https://kns.cnki.net/file?id=signed#page=1'
  };
  const duplicate = {
    ...base,
    id: 'two',
    downloadUrl: 'https://kns.cnki.net/file?id=signed#page=2'
  };
  assert.equal(core.mergeItems([base, duplicate]).length, 1);
});

test('a genuine PDF on an allowed final host is accepted', () => {
  const decision = core.decideResponse({
    status: 200,
    finalUrl: 'https://c61.cnki.net/download/file.pdf?sig=ok',
    responseHeaders: 'Content-Type: application/pdf\r\nContent-Length: 18\r\n',
    body: pdfBytes
  });
  assert.equal(decision.ok, true);
  assert.equal(decision.kind, 'pdf');
});

test('a 200 login or CAPTCHA HTML response is never accepted as PDF and stops the queue', () => {
  const login = core.decideResponse({
    status: 200,
    finalUrl: 'https://login.cnki.net/login',
    responseHeaders: 'Content-Type: text/html; charset=utf-8\r\n',
    body: new TextEncoder().encode('<title>用户登录</title><form action="/login"><input type="password"></form>')
  });
  assert.deepEqual(
    { ok: login.ok, kind: login.kind, stopQueue: login.stopQueue, retryable: login.retryable },
    { ok: false, kind: 'login', stopQueue: true, retryable: false }
  );

  const captcha = core.decideResponse({
    status: 200,
    finalUrl: 'https://kns.cnki.net/verify/home',
    responseHeaders: 'Content-Type: text/html\r\n',
    body: new TextEncoder().encode('<title>安全验证</title><div class="tCaptchaDyMainWrap">拖动拼图</div>')
  });
  assert.equal(captcha.kind, 'captcha');
  assert.equal(captcha.stopQueue, true);
});

test('an empty 200 response on a login URL still stops the queue', () => {
  const decision = core.decideResponse({
    status: 200,
    finalUrl: 'https://login.cnki.net/',
    responseHeaders: '',
    body: new Uint8Array()
  });
  assert.deepEqual(
    { kind: decision.kind, stopQueue: decision.stopQueue, retryable: decision.retryable },
    { kind: 'login', stopQueue: true, retryable: false }
  );
});

test('PDF MIME without the PDF signature is rejected', () => {
  const decision = core.decideResponse({
    status: 200,
    finalUrl: 'https://kns.cnki.net/file.pdf',
    responseHeaders: 'Content-Type: application/pdf\r\n',
    body: new TextEncoder().encode('<html>not a PDF</html>')
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.kind, 'invalid_pdf');
  assert.equal(decision.retryable, false);
});

test('rate limits and transient failures are retryable and honor Retry-After', () => {
  const now = Date.parse('2026-11-18T00:00:00Z');
  const limited = core.decideResponse({
    status: 429,
    finalUrl: 'https://kns.cnki.net/download',
    responseHeaders: 'Retry-After: 15\r\nContent-Type: text/html\r\n',
    body: new Uint8Array(),
    nowMs: now
  });
  assert.equal(limited.kind, 'rate_limit');
  assert.equal(limited.retryable, true);
  assert.equal(limited.retryAfterMs, 15_000);

  const unavailable = core.decideResponse({
    status: 503,
    finalUrl: 'https://kns.cnki.net/download',
    responseHeaders: 'Retry-After: Wed, 18 Nov 2026 00:02:00 GMT\r\n',
    body: new Uint8Array(),
    nowMs: now
  });
  assert.equal(unavailable.kind, 'transient');
  assert.equal(unavailable.retryable, true);
  assert.equal(unavailable.retryAfterMs, 120_000);
});

test('partial, denied, and off-host responses are rejected with distinct outcomes', () => {
  assert.equal(
    core.decideResponse({ status: 206, finalUrl: 'https://kns.cnki.net/file', body: pdfBytes }).kind,
    'partial'
  );
  const denied = core.decideResponse({
    status: 403,
    finalUrl: 'https://kns.cnki.net/file',
    responseHeaders: '',
    body: new Uint8Array()
  });
  assert.equal(denied.kind, 'forbidden');
  assert.equal(denied.stopQueue, true);

  const offHost = core.decideResponse({
    status: 200,
    finalUrl: 'https://files.example.com/file.pdf',
    responseHeaders: 'Content-Type: application/pdf\r\n',
    body: pdfBytes
  });
  assert.equal(offHost.kind, 'off_host');
  assert.equal(offHost.ok, false);
  assert.equal(offHost.stopQueue, true);
});

test('an oversized Blob is rejected before it is converted to an ArrayBuffer', async () => {
  let arrayBufferCalled = false;
  const oversizedBlob = {
    size: 11,
    async arrayBuffer() {
      arrayBufferCalled = true;
      return new ArrayBuffer(11);
    }
  };

  await assert.rejects(
    core.responseBodyToArrayBuffer({ response: oversizedBlob }, 10),
    (error) => error && error.code === 'too_large'
  );
  assert.equal(arrayBufferCalled, false);
});

