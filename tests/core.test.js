'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../cnki-newspaper-pdf.user.js');

test('allows only HTTPS CNKI hosts without accepting lookalike domains', () => {
  assert.equal(core.isAllowedCnkiUrl('https://navi.cnki.net/knavi/newspapers/index'), true);
  assert.equal(core.isAllowedCnkiUrl('https://kns.cnki.net/kcms2/article/abstract?v=signed'), true);
  assert.equal(core.isAllowedCnkiUrl('https://bar.cnki.net/bar/download/order?id=signed'), true);
  assert.equal(core.isAllowedCnkiUrl('http://kns.cnki.net/file.pdf'), false);
  assert.equal(core.isAllowedCnkiUrl('https://cnki.net.evil.example/file.pdf'), false);
  assert.equal(core.isAllowedCnkiUrl('javascript:alert(1)'), false);
});

test('deduplication removes only the fragment and preserves signed query order', () => {
  const first = 'https://kns.cnki.net/download?b=2&a=1&sig=A%2FB#page=2';
  const reordered = 'https://kns.cnki.net/download?a=1&b=2&sig=A%2FB#page=2';
  assert.equal(
    core.canonicalDownloadKey(first),
    'https://kns.cnki.net/download?b=2&a=1&sig=A%2FB'
  );
  assert.notEqual(core.canonicalDownloadKey(first), core.canonicalDownloadKey(reordered));
});

test('classification uses the PDF control itself and keeps article rows as articles', () => {
  assert.equal(core.classifyPdfCandidate({ label: '整期 PDF 下载' }), 'issue');
  assert.equal(core.classifyPdfCandidate({ label: '第03版 原版PDF', pageNo: '003' }), 'layout');
  assert.equal(core.classifyPdfCandidate({ label: 'PDF下载', inArticleRow: true }), 'article');
  assert.equal(
    core.classifyPdfCandidate({
      label: 'PDF下载',
      context: '本期整期目录',
      inArticleRow: true,
      pageNo: '001'
    }),
    'article'
  );
  assert.equal(core.classifyPdfCandidate({ label: 'PDF下载', context: '人民日报 2026-11-01' }), 'unknown');
});

test('CNKI advertisement PDFs are excluded from article download candidates', () => {
  assert.equal(
    core.isExcludedArticlePdfUrl('https://a.cnki.net/gw/api/get/pdf/ads/v1/pdf/2026/9/ad-file.pdf'),
    true
  );
  assert.equal(
    core.isExcludedArticlePdfUrl('https://docdown.cnki.net/docdown/fulltext/download?q=signed&invoice=signed'),
    false
  );
});

test('the official article download entry requires a non-empty id', () => {
  assert.equal(
    core.isOfficialArticleDownloadUrl('https://bar.cnki.net/bar/download/order?id=signed-token'),
    true
  );
  assert.equal(core.isOfficialArticleDownloadUrl('https://bar.cnki.net/bar/download/order?id='), false);
  assert.equal(core.isOfficialArticleDownloadUrl('https://bar.cnki.net/bar/download/order'), false);
  assert.equal(core.isOfficialArticleDownloadUrl('https://bar.cnki.net/bar/download/other?id=signed-token'), false);
});

test('the explicit PDF control wins over earlier ad, HTML, and CAJ links', () => {
  const pdf = {
    type: 'article',
    downloadLabel: 'PDF下载 pdfDown pdfDown btn-dlpdf',
    downloadUrl: 'https://bar.cnki.net/bar/download/order?id=pdf-token'
  };
  const selected = core.selectArticlePdfCandidate([
    {
      type: 'article',
      downloadLabel: '推广材料',
      downloadUrl: 'https://a.cnki.net/gw/api/get/pdf/ads/v1/pdf/2026/9/ad-file.pdf'
    },
    {
      type: 'article',
      downloadLabel: 'HTML阅读 btn-html',
      downloadUrl: 'https://bar.cnki.net/bar/download/order?id=html-token'
    },
    {
      type: 'article',
      downloadLabel: 'CAJ下载 cajDown btn-dlcaj',
      downloadUrl: 'https://bar.cnki.net/bar/download/order?id=caj-token'
    },
    pdf
  ]);
  assert.equal(selected, pdf);
});

test('an article page containing only generic or advertisement PDFs has no body-PDF candidate', () => {
  assert.equal(core.selectArticlePdfCandidate([
    {
      type: 'article',
      downloadLabel: '推广材料',
      downloadUrl: 'https://a.cnki.net/gw/api/get/pdf/ads/v1/pdf/2026/9/ad-file.pdf'
    },
    {
      type: 'article',
      downloadLabel: '附件',
      downloadUrl: 'https://piccache.cnki.net/promotions/brochure.pdf'
    }
  ]), null);
});

test('an official article entry is resolved for page-native handoff from the date page', () => {
  assert.deepEqual(
    core.buildArticleDownloadResolution(
      {
        type: 'article',
        downloadLabel: 'PDF下载 pdfDown',
        downloadUrl: 'https://bar.cnki.net/bar/download/order?id=pdf-token'
      },
      'https://kns.cnki.net/kcms2/article/abstract?v=article-token'
    ),
    {
      url: 'https://bar.cnki.net/bar/download/order?id=pdf-token',
      mode: 'page-native',
      sourceUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=article-token'
    }
  );
});

test('an explicit direct PDF keeps the byte-verified download path', () => {
  assert.deepEqual(
    core.buildArticleDownloadResolution(
      {
        type: 'article',
        downloadLabel: 'PDF下载',
        downloadUrl: 'https://docdown.cnki.net/docdown/fulltext/download?q=signed&invoice=signed'
      },
      'https://kns.cnki.net/kcms2/article/abstract?v=article-token'
    ),
    {
      url: 'https://docdown.cnki.net/docdown/fulltext/download?q=signed&invoice=signed',
      mode: 'verified',
      sourceUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=article-token'
    }
  );
});

test('native download frames classify access blocks and source rejection', () => {
  assert.equal(core.classifyNativeDownloadFrame({
    url: 'https://login.cnki.net/login/?returnUrl=signed',
    title: '用户登录',
    text: '请登录'
  }), 'login');
  assert.equal(core.classifyNativeDownloadFrame({
    url: 'https://verify.cnki.net/',
    title: '安全验证',
    text: '拖动下方拼图完成验证'
  }), 'captcha');
  assert.equal(core.classifyNativeDownloadFrame({
    url: 'https://bar.cnki.net/bar/ErrorMsg.html?code=01',
    title: '系统提示',
    text: '来源应用不正确(01)'
  }), 'source_invalid');
  assert.equal(core.classifyNativeDownloadFrame({
    url: 'https://bar.cnki.net/bar/ErrorMsg.html',
    title: '系统提示',
    text: '下载失败'
  }), 'native_failed');
});

test('only CNKI frame reports with the expected marker and token are trusted', () => {
  const payload = {
    source: 'cnki-newspaper-pdf-assistant',
    type: 'native-download-event',
    token: 'cnki-newspaper-pdf-frame-item-123',
    event: 'error',
    code: 'login'
  };
  assert.equal(core.isTrustedNativeDownloadMessage(payload, 'https://login.cnki.net'), true);
  assert.equal(core.isTrustedNativeDownloadMessage({
    source: 'cnki-newspaper-pdf-assistant',
    type: 'native-download-event',
    token: 'cnki-newspaper-pdf-frame-item-123',
    event: 'started',
    url: 'https://bar.cnki.net/bar/download/order?id=pdf-token',
    articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=article-token'
  }, 'https://kns.cnki.net'), true);
  assert.equal(core.isTrustedNativeDownloadMessage({
    source: 'cnki-newspaper-pdf-assistant',
    type: 'native-download-event',
    token: 'cnki-newspaper-pdf-frame-item-123',
    event: 'started',
    url: 'https://a.cnki.net/gw/api/get/pdf/ads/v1/pdf/ad.pdf',
    articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=article-token'
  }, 'https://kns.cnki.net'), false);
  assert.equal(core.isTrustedNativeDownloadMessage({
    source: 'cnki-newspaper-pdf-assistant',
    type: 'native-download-event',
    token: 'cnki-newspaper-pdf-frame-item-123',
    event: 'started',
    url: 'https://bar.cnki.net/bar/download/order?id=pdf-token'
  }, 'https://kns.cnki.net'), false);
  assert.equal(core.isTrustedNativeDownloadMessage(payload, 'https://cnki.net.evil.example'), false);
  assert.equal(core.isTrustedNativeDownloadMessage({ ...payload, token: 'other-frame' }, 'https://login.cnki.net'), false);
  assert.equal(core.isTrustedNativeDownloadMessage({ ...payload, source: 'other-script' }, 'https://login.cnki.net'), false);
  assert.equal(core.isTrustedNativeDownloadMessage({ ...payload, event: 'started' }, 'https://login.cnki.net'), false);
});

test('a hidden article frame clicks only an official PDF control from an article detail URL', () => {
  const official = {
    type: 'article',
    downloadLabel: 'PDF下载 pdfDown',
    downloadUrl: 'https://bar.cnki.net/bar/download/order?id=pdf-token'
  };
  assert.deepEqual(
    core.buildNativeArticleFrameAction(
      'https://kns.cnki.net/kcms2/article/abstract?v=article-token',
      official,
      'https://navi.cnki.net/knavi/detail?p=paper-token'
    ),
    { kind: 'download', url: official.downloadUrl }
  );
  assert.deepEqual(
    core.buildNativeArticleFrameAction(
      'https://navi.cnki.net/knavi/detail?p=paper-token',
      official,
      'https://navi.cnki.net/knavi/detail?p=paper-token'
    ),
    { kind: 'error', code: 'native_failed' }
  );
  assert.deepEqual(
    core.buildNativeArticleFrameAction(
      'https://kns.cnki.net/kcms2/article/abstract?v=article-token',
      {
        type: 'article',
        downloadLabel: '推广材料',
        downloadUrl: 'https://a.cnki.net/gw/api/get/pdf/ads/v1/pdf/ad.pdf'
      },
      'https://navi.cnki.net/knavi/detail?p=paper-token'
    ),
    { kind: 'error', code: 'no_pdf_link' }
  );
  assert.deepEqual(
    core.buildNativeArticleFrameAction(
      'https://kns.cnki.net/kcms2/article/abstract?v=article-token',
      official,
      'https://evil.example/embed'
    ),
    { kind: 'error', code: 'native_failed' }
  );
});

test('known download URLs are normalized through the same ad and mode guard', () => {
  assert.equal(core.buildKnownDownloadResolution({
    type: 'article',
    articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=article-token',
    downloadUrl: 'https://a.cnki.net/gw/api/get/pdf/ads/v1/pdf/ad.pdf'
  }, 'https://navi.cnki.net/knavi/detail?p=paper-token'), null);
  assert.deepEqual(core.buildKnownDownloadResolution({
    type: 'article',
    articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=article-token',
    downloadUrl: 'https://bar.cnki.net/bar/download/order?id=pdf-token'
  }, 'https://navi.cnki.net/knavi/detail?p=paper-token'), {
    url: 'https://bar.cnki.net/bar/download/order?id=pdf-token',
    mode: 'page-native',
    sourceUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=article-token'
  });
});

test('a native started event enters an error grace window instead of claiming immediate success', () => {
  const expectedUrl = 'https://bar.cnki.net/bar/download/order?id=first-load-token';
  const liveUrl = 'https://bar.cnki.net/bar/download/order?id=second-load-token';
  const articleUrl = 'https://kns.cnki.net/kcms2/article/abstract?v=article-token';
  assert.equal(core.decideNativeDownloadMessage({
    settled: false,
    started: false,
    expectedUrl,
    sourceUrl: articleUrl
  }, {
    event: 'started',
    url: liveUrl,
    articleUrl
  }), 'start-grace');
  assert.equal(core.decideNativeDownloadMessage({
    settled: false,
    started: true,
    expectedUrl,
    sourceUrl: articleUrl
  }, {
    event: 'started',
    url: liveUrl,
    articleUrl
  }), 'ignore');
  assert.equal(core.decideNativeDownloadMessage({
    settled: false,
    started: false,
    expectedUrl,
    sourceUrl: articleUrl
  }, {
    event: 'error',
    code: 'source_invalid'
  }), 'reject-error');
  assert.equal(core.decideNativeDownloadMessage({
    settled: false,
    started: false,
    expectedUrl,
    sourceUrl: articleUrl
  }, {
    event: 'started',
    url: liveUrl,
    articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=different-article'
  }), 'reject-mismatch');
});

test('a native frame navigation notice extends the grace window before a slow access page loads', () => {
  const payload = {
    source: 'cnki-newspaper-pdf-assistant',
    type: 'native-download-event',
    token: 'cnki-newspaper-pdf-frame-item-123',
    event: 'navigating'
  };
  assert.equal(core.isTrustedNativeDownloadMessage(payload, 'https://kns.cnki.net'), true);
  assert.equal(core.isTrustedNativeDownloadMessage(payload, 'https://login.cnki.net'), false);
  assert.equal(core.decideNativeDownloadMessage({ settled: false, started: true }, payload), 'extend-grace');
  assert.equal(core.decideNativeDownloadMessage({ settled: true, started: true }, payload), 'ignore');
  assert.equal(core.decideNativeDownloadMessage({ settled: false, started: false }, payload), 'ignore');
});

test('a native error arriving after handoff settlement is ignored instead of mutating the queue', () => {
  assert.equal(core.decideNativeDownloadMessage({
    settled: true,
    started: true
  }, {
    event: 'error',
    code: 'captcha'
  }), 'ignore');
});

test('access-block detection rejects verification, login, payment, and permission pages', () => {
  assert.equal(
    core.looksLikeAccessBlock('<html><title>安全验证</title><div class="tCaptchaDyMainWrap">拖动拼图</div></html>'),
    'captcha'
  );
  assert.equal(
    core.looksLikeAccessBlock('<html><title>用户登录</title><form action="/login"><input type="password"></form></html>'),
    'login'
  );
  assert.equal(
    core.looksLikeAccessBlock('<html><title>购买全文</title><div>余额不足，请充值后下载</div></html>'),
    'payment'
  );
  assert.equal(
    core.looksLikeAccessBlock('<html><title>系统提示</title><p>您没有权限访问该资源</p></html>'),
    'forbidden'
  );
});

test('a normal article page is not blocked merely because its header says personal login', () => {
  const html = `
    <html><title>文章详情</title><header>个人登录</header>
      <main class="wx-tit"><h1>新闻标题</h1></main>
      <a id="pdfDown" href="/download?id=signed">PDF下载</a>
    </html>`;
  assert.equal(core.looksLikeAccessBlock(html), null);
});

test('loading a CAPTCHA library alone does not mean a challenge is active', () => {
  const html = `
    <html><title>文章详情</title>
      <script src="https://turing.captcha.qcloud.com/TJCaptcha.js"></script>
      <main><h1>新闻标题</h1></main>
      <a class="btn-dlpdf" href="/download?id=signed">PDF下载</a>
    </html>`;
  assert.equal(core.looksLikeAccessBlock(html, 'https://kns.cnki.net/kcms2/article/abstract?v=signed'), null);
});

test('an empty response still detects login and verification from the final URL', () => {
  assert.equal(core.looksLikeAccessBlock('', 'https://login.cnki.net/'), 'login');
  assert.equal(core.looksLikeAccessBlock('', 'https://passport.cnki.net/signin?return=x'), 'login');
  assert.equal(
    core.looksLikeAccessBlock('<html><title>用户登录</title></html>', 'https://login.cnki.net/login?return=/verify/'),
    'login'
  );
  assert.equal(core.looksLikeAccessBlock('', 'https://kns.cnki.net/verify/home'), 'captcha');
  assert.equal(core.looksLikeAccessBlock('', 'https://verify.cnki.net/'), 'captcha');
  assert.equal(core.looksLikeAccessBlock('', 'https://kns.cnki.net/user/login.aspx?return=x'), 'login');
  assert.equal(core.looksLikeAccessBlock('', 'https://kns.cnki.net/security/captcha.aspx'), 'captcha');
});

test('strong access-control evidence is not masked by a leftover PDF control', () => {
  assert.equal(
    core.looksLikeAccessBlock('<title>用户登录</title><a id="pdfDown" hidden>PDF下载</a>'),
    'login'
  );
  assert.equal(
    core.looksLikeAccessBlock('<title>系统提示</title><p>下载次数已达上限</p><a id="pdfDown">PDF下载</a>'),
    'quota'
  );
  assert.equal(
    core.looksLikeAccessBlock('<title>系统提示</title><p>您没有权限访问该资源</p><a id="pdfDown">PDF下载</a>'),
    'forbidden'
  );
});

test('article titles and prose containing purchase or login words are not treated as access pages', () => {
  assert.equal(
    core.looksLikeAccessBlock('<title>消费者购买意愿研究 - 中国知网</title><a id="pdfDown" href="/download">PDF下载</a>'),
    null
  );
  assert.equal(
    core.looksLikeAccessBlock('<title>统一平台登录更便捷 - 中国知网</title><a id="pdfDown" href="/download">PDF下载</a>'),
    null
  );
  assert.equal(
    core.looksLikeAccessBlock('<title>新闻研究</title><p>文章讨论“购买全文”服务的行业影响。</p><a id="pdfDown" href="/download">PDF下载</a>'),
    null
  );
});

test('PDF validation requires the signature at byte zero', () => {
  assert.equal(core.hasPdfSignature(new TextEncoder().encode('%PDF-1.7\nbody')), true);
  assert.equal(core.hasPdfSignature(new TextEncoder().encode(' %PDF-1.7\nbody')), false);
  assert.equal(core.hasPdfSignature(new TextEncoder().encode('<html>login</html>')), false);
});

test('Retry-After accepts delta seconds and HTTP dates', () => {
  const now = Date.parse('2026-11-18T00:00:00Z');
  assert.equal(core.parseRetryAfter('120', now), 120_000);
  assert.equal(core.parseRetryAfter('Wed, 18 Nov 2026 00:02:00 GMT', now), 120_000);
  assert.equal(core.parseRetryAfter('not-a-date', now), null);
  assert.equal(core.parseRetryAfter('-1', now), null);
});

test('article, layout, and issue filenames are visibly distinct', () => {
  assert.equal(
    core.buildFilename({
      date: '2026-11-01',
      newspaper: '人民日报',
      type: 'article',
      pageNo: '001',
      title: '“互联网这一关必须要过”'
    }),
    '2026-11-01_人民日报_文章_版001_“互联网这一关必须要过”.pdf'
  );
  assert.equal(
    core.buildFilename({
      date: '2026-11-01',
      newspaper: '人民日报',
      type: 'layout',
      pageNo: '003',
      title: '要闻'
    }),
    '2026-11-01_人民日报_版面_版003_要闻.pdf'
  );
  assert.equal(
    core.buildFilename({ date: '2026-11-01', newspaper: '人民日报', type: 'issue' }),
    '2026-11-01_人民日报_整期.pdf'
  );
});

test('filename builder removes path/control/bidi characters and keeps one PDF extension', () => {
  const filename = core.buildFilename({
    date: '2026/11/01',
    newspaper: '人民\\日报',
    type: 'article',
    pageNo: '001',
    title: 'CON:\u202E../题名.pdf'
  });
  assert.equal(/[\\/:*?"<>|\u0000-\u001f\u202a-\u202e]/u.test(filename), false);
  assert.equal((filename.match(/\.pdf/gi) || []).length, 1);
  assert.equal(filename.endsWith('.pdf'), true);
  assert.ok(new TextEncoder().encode(filename).length <= 180);
});

test('filename builder truncates by UTF-8 bytes without splitting a code point', () => {
  const filename = core.buildFilename({
    date: '2026-11-01',
    newspaper: '人民日报',
    type: 'article',
    pageNo: '001',
    title: '报'.repeat(200)
  });
  assert.ok(new TextEncoder().encode(filename).length <= 180);
  assert.equal(filename.endsWith('.pdf'), true);
  assert.equal(filename.includes('\uFFFD'), false);
});

test('unique filenames use case-insensitive deterministic suffixes', () => {
  const used = new Set();
  assert.equal(core.allocateUniqueFilename('News.PDF', used), 'News.PDF');
  assert.equal(core.allocateUniqueFilename('news.pdf', used), 'news (2).pdf');
  assert.equal(core.allocateUniqueFilename('news.pdf', used), 'news (3).pdf');
});

test('a duplicate suffix never pushes a filename beyond the UTF-8 byte limit', () => {
  const longName = `${'报'.repeat(58)}.pdf`;
  const used = new Set();
  const first = core.allocateUniqueFilename(longName, used);
  const second = core.allocateUniqueFilename(longName, used);
  assert.ok(new TextEncoder().encode(first).length <= 180);
  assert.ok(new TextEncoder().encode(second).length <= 180);
  assert.match(second, / \(2\)\.pdf$/u);
});

test('Content-Disposition prefers filename-star and discards path segments', () => {
  assert.equal(
    core.parseContentDispositionFilename("attachment; filename=old.pdf; filename*=UTF-8''%E4%BA%BA%E6%B0%91%E6%97%A5%E6%8A%A5.pdf"),
    '人民日报.pdf'
  );
  assert.equal(
    core.parseContentDispositionFilename('attachment; filename="../../unsafe.pdf"'),
    'unsafe.pdf'
  );
});

test('settings clamp request pacing and retry bounds', () => {
  assert.deepEqual(core.normalizeSettings({ intervalMs: 10, retries: 99, scanAllPages: false, saveAs: true }), {
    intervalMs: 3000,
    retries: 3,
    scanAllPages: false,
    saveAs: true
  });
  assert.deepEqual(core.normalizeSettings({ intervalMs: 999999, retries: -4 }), {
    intervalMs: 60000,
    retries: 0,
    scanAllPages: true,
    saveAs: false
  });
});

test('a scan result is valid only while the newspaper/date fingerprint is unchanged', () => {
  const started = { fingerprint: 'detail-url|人民日报|2026-11-01|signed-date-a' };
  assert.equal(core.pageContextMatches(started, { ...started }), true);
  assert.equal(
    core.pageContextMatches(started, { fingerprint: 'detail-url|人民日报|2026-11-02|signed-date-b' }),
    false
  );
  assert.equal(core.pageContextMatches(null, started), false);
});

test('a PDF control inside a hidden ancestor is treated as hidden', () => {
  const hiddenParent = {
    hidden: true,
    parentElement: null,
    getAttribute: () => null,
    matches: () => false
  };
  const link = {
    hidden: false,
    parentElement: hiddenParent,
    getAttribute: () => null,
    matches: () => false
  };
  assert.equal(core.elementLooksHidden(link), true);
});

test('a preloaded CAPTCHA inside a transparent ancestor is not visually active', () => {
  assert.equal(core.visibilitySnapshotIsVisible({
    nativeVisible: true,
    styles: [
      { display: 'block', visibility: 'visible', opacity: '1', contentVisibility: 'visible' },
      { display: 'block', visibility: 'visible', opacity: '0', contentVisibility: 'visible' }
    ],
    rect: { left: 200, top: 100, right: 600, bottom: 400, width: 400, height: 300 },
    viewport: { width: 1200, height: 800 }
  }), false);
});

test('a CAPTCHA outside the viewport is not visually active', () => {
  assert.equal(core.visibilitySnapshotIsVisible({
    nativeVisible: true,
    styles: [{ display: 'block', visibility: 'visible', opacity: '1', contentVisibility: 'visible' }],
    rect: { left: -900, top: 100, right: -500, bottom: 400, width: 400, height: 300 },
    viewport: { width: 1200, height: 800 }
  }), false);
});

test('a visible in-viewport CAPTCHA remains active', () => {
  assert.equal(core.visibilitySnapshotIsVisible({
    nativeVisible: true,
    styles: [{ display: 'flex', visibility: 'visible', opacity: '1', contentVisibility: 'visible' }],
    rect: { left: 200, top: 100, right: 600, bottom: 400, width: 400, height: 300 },
    viewport: { width: 1200, height: 800 }
  }), true);
});

