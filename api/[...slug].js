/**
 * Vercel Serverless 统一 API 入口
 * 所有 /api/* 请求都路由到这里，复用 server.js 中的业务与 Postgres 存储逻辑
 */
const { handleApi } = require('../server.js');

module.exports = async function handler(req, res) {
  try {
    const raw = new URL(req.url || '/api/ping', `http://${req.headers.host || 'localhost'}`);
    let pathname = raw.pathname;
    const slug = req.query && req.query.slug;
    const parts = Array.isArray(slug) ? slug.filter(Boolean) : (slug ? [slug] : []);
    if (parts.length > 0) pathname = '/api/' + parts.join('/');
    const url = new URL(pathname + raw.search, `http://${req.headers.host || 'localhost'}`);
    if (req.query && typeof req.query === 'object') {
      for (const [k, v] of Object.entries(req.query)) {
        if (k === 'slug' || url.searchParams.has(k) || v === undefined || v === null) continue;
        url.searchParams.set(k, Array.isArray(v) ? String(v[0]) : String(v));
      }
    }
    await handleApi(req, res, url);
  } catch (e) {
    console.error('API handler error:', e);
    if (!res.writableEnded) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: '服务器开小差了，请稍后再试' }));
    }
  }
};
