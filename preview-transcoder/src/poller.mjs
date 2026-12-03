// LT に「変換する対象」を定期的に聞き、reconciler に反映する。
// LT に届かない間は現状を保ち、graceMs 続いたら全て止める（LT が落ちたまま変換を続けない）。

// hostStats（任意。src/hoststats.mjs）があれば、聞くたびにこの機械の状態を本文に載せる（LT のメトリクス画面用。古い LT は読まない）。

export function createPoller({ ltUrl, serviceKey, reconciler, fetchImpl = fetch, log = () => {}, graceMs = 60000, now = () => Date.now(), hostStats = null }) {
  const endpoint = `${ltUrl.replace(/\/+$/, '')}/api/livekit/preview-jobs`;
  let lastOk = now();
  let lastProblem = '';
  let stoppedForProblem = false;

  function problem(text) {
    if (text !== lastProblem) { log(text); lastProblem = text; }
  }

  /** 1 回聞いて反映する。次に聞くまでの待ち時間（ms）を返す。 */
  /** 要求の本文。機械の状態が読めなくても、仕事を聞くのは止めない */
  function requestBody() {
    if (!hostStats) return '{}';
    try {
      return JSON.stringify({ host: hostStats.sample() });
    } catch {
      return '{}';
    }
  }

  async function tick() {
    let res;
    try {
      res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' },
        body: requestBody(),
        signal: AbortSignal.timeout(8000),
      });
    } catch (e) {
      problem(`LT に接続できません（${e.message}）。再試行します`);
      return afterFailure(2000);
    }
    if (res.status === 403) { problem('LT が変換キーを受け付けません（PREVIEW_SERVICE_KEY が、LT で発行した変換キーと違います）'); return afterFailure(30000, true); }
    if (res.status === 503) { problem('LT の台帳で、この中継サーバが停止中です（サーバ管理の画面で「使用中」に戻すと再開します）'); return afterFailure(30000, true); }
    if (!res.ok) { problem(`LT の応答が異常です（HTTP ${res.status}）`); return afterFailure(5000); }
    let body;
    try { body = await res.json(); } catch (e) { problem('LT の応答を読めません'); return afterFailure(5000); }
    if (lastProblem) { log('LT と通信できています'); lastProblem = ''; }
    lastOk = now();
    stoppedForProblem = false;
    await reconciler.apply(body);
    return Math.max(500, Number(body.pollMs) || 2000);
  }

  async function afterFailure(waitMs, stopNow = false) {
    if (!stoppedForProblem && (stopNow || now() - lastOk > graceMs)) {
      stoppedForProblem = true;
      await reconciler.stopAll();
    }
    return waitMs;
  }

  return { tick };
}
