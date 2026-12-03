'use strict';

// 死活（GET /healthz）。仕様: doc/v2/06_api_realtime.md §2.7、11 D-5、02 §4
//   DB に接続できるか（ltcs_app で SELECT 1。2 秒で打ち切り）だけを見る。ログイン不要。個人の情報・設定は返さない。
//   200 {status: "ok", db: "ok"} ／ 503 {status: "error", db: "error"}。外の監視（既存の Prometheus の blackbox など）から叩く。

/**
 * @param {{ pools: {app: {query: Function}}, timeoutMs?: number, log?: Console }} deps
 */
function healthz({ pools, timeoutMs = 2000, log = console }) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    let timer = null;
    try {
      await Promise.race([
        pools.app.query('SELECT 1'),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`${timeoutMs} ms で応答なし`)), timeoutMs);
        }),
      ]);
      res.json({ status: 'ok', db: 'ok' });
    } catch (e) {
      log.error(`[healthz] DB に接続できません: ${e.message}`);
      res.status(503).json({ status: 'error', db: 'error' });
    } finally {
      clearTimeout(timer);
    }
  };
}

module.exports = { healthz };
