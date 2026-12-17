import assert from 'node:assert/strict';
import test from 'node:test';
import { formatCurrencyPrice, isPrivateIpAddress, parseProductHtml, validatePublicHttpUrl } from '../gateway/product-url-extract.ts';

test('SSRF guard blocks private, loopback, metadata, and unsafe URLs', async () => {
  assert.equal(isPrivateIpAddress('127.0.0.1'), true);
  assert.equal(isPrivateIpAddress('10.0.0.5'), true);
  assert.equal(isPrivateIpAddress('172.16.1.1'), true);
  assert.equal(isPrivateIpAddress('192.168.1.10'), true);
  assert.equal(isPrivateIpAddress('169.254.169.254'), true);
  assert.equal(isPrivateIpAddress('::1'), true);
  assert.equal(isPrivateIpAddress('8.8.8.8'), false);

  for (const bad of [
    'http://127.0.0.1:4174/api/health',
    'http://localhost:5173/scenarios',
    'http://169.254.169.254/latest/meta-data/',
    'https://user:pass@example.com/product',
    'javascript:alert(1)',
    'file:///etc/passwd',
  ]) {
    await assert.rejects(() => validatePublicHttpUrl(bad));
  }
});

test('parseProductHtml extracts JSON-LD Product fields, gallery images, and reviews', () => {
  const html = `<!doctype html><html><head>
    <script type="application/ld+json">{
      "@context": "https://schema.org",
      "@type": "Product",
      "name": "SOLIS Peptide Barrier Serum",
      "brand": { "@type": "Brand", "name": "SOLIS" },
      "description": "Lightweight 5-peptide barrier serum for glass skin hydration.",
      "image": ["https://cdn.example.com/serum-1.jpg", "/images/serum-2.webp"],
      "offers": { "@type": "Offer", "price": "38000", "priceCurrency": "KRW" },
      "review": [{ "@type": "Review", "reviewBody": "Absorbs in seconds with zero stickiness." }]
    }</script>
  </head><body></body></html>`;

  const res = parseProductHtml(html, 'https://shop.example.com/p/1', 'https://shop.example.com/p/1');
  assert.equal(res.status, 'extracted');
  assert.equal(res.sourceKind, 'json-ld');
  assert.equal(res.productName, 'SOLIS Peptide Barrier Serum');
  assert.equal(res.brand, 'SOLIS');
  assert.equal(res.salePrice, '₩38,000');
  assert.deepEqual(res.images, ['https://cdn.example.com/serum-1.jpg', 'https://shop.example.com/images/serum-2.webp']);
  assert.deepEqual(res.reviews, ['Absorbs in seconds with zero stickiness.']);
});

test('parseProductHtml extracts Naver SmartStore __PRELOADED_STATE__', () => {
  const state = {
    product: {
      A: {
        name: '세라마이드 수분 장벽 크림 80ml',
        salePrice: 32000,
        discountedSalePrice: 24900,
        representativeImageUrl: 'https://shop-phinf.pstatic.net/20261201/main.jpg',
        productImages: [{ url: 'https://shop-phinf.pstatic.net/20261201/detail1.jpg' }],
        channel: { channelName: '더마랩 공식스토어' },
      },
    },
  };
  const html = `<html><head><script>window.__PRELOADED_STATE__ = ${JSON.stringify(state)};</script></head></html>`;
  const res = parseProductHtml(html, 'https://shopping.naver.com/window-products/beauty/6816501251', 'https://shopping.naver.com/window-products/beauty/6816501251');
  assert.equal(res.status, 'extracted');
  assert.equal(res.sourceKind, 'naver-state');
  assert.equal(res.productName, '세라마이드 수분 장벽 크림 80ml');
  assert.equal(res.brand, '더마랩 공식스토어');
  assert.equal(res.salePrice, '₩24,900');
  assert.equal(res.originalPrice, '₩32,000');
  assert.equal(res.images.length, 2);
});

test('parseProductHtml reports blocked honestly on anti-bot challenge HTML without fabricating fields', () => {
  const html = '<html><body><h1>Access Denied</h1><p>Please complete captcha verification.</p></body></html>';
  const res = parseProductHtml(html, 'https://shopping.naver.com/p/1', 'https://shopping.naver.com/p/1');
  assert.equal(res.status, 'blocked');
  assert.equal(res.productName, undefined);
  assert.equal(res.salePrice, undefined);
  assert.deepEqual(res.images, []);
});

test('formatCurrencyPrice formats major currencies cleanly', () => {
  assert.equal(formatCurrencyPrice(29000, 'KRW'), '₩29,000');
  assert.equal(formatCurrencyPrice(79, 'USD'), '$79');
  assert.equal(formatCurrencyPrice(599, 'CNY'), '¥599');
});
