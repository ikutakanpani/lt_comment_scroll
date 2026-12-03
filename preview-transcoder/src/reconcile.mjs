// LT の preview-jobs の応答どおりになるように、接続を増減する（映像の処理そのものは media に任せる）。
// media は差し替えられる（テストでは偽物を渡す）。
//   media.openOutput({ url, token, video }) → Promise<output>
//   output.addSource({ id, url, token }) → Promise<void> / output.removeSource(id) → Promise<void>
//   output.close() → Promise<void> / output.closed（切断されたら true）/ output.failed(id)（そのソースが切れたら true）

export function createReconciler({ media, log = () => {}, urlOverride = '' }) {
  const sessions = new Map(); // eventId -> { output, sources:Set<id> }
  let running = Promise.resolve();

  const urlOf = (url) => urlOverride || url;

  // 同じ失敗を、聞き直すたびに書かない（内容が変わったときだけ書き、直ったら忘れる）
  const lastProblem = new Map();
  function problem(key, text) {
    if (lastProblem.get(key) === text) return;
    lastProblem.set(key, text);
    log(text);
  }
  const solved = (key) => lastProblem.delete(key);

  async function closeSession(eventId) {
    const s = sessions.get(eventId);
    if (!s) return;
    sessions.delete(eventId);
    try { await s.output.close(); } catch (e) { log(`[${eventId}] 終了時のエラー: ${e.message}`); }
    log(`[${eventId}] 変換を止めました`);
  }

  async function applyNow(resp) {
    const jobs = Array.isArray(resp && resp.jobs) ? resp.jobs : [];
    const video = resp.video;
    const wanted = new Set(jobs.map((j) => j.eventId));
    for (const eventId of Array.from(sessions.keys())) {
      if (!wanted.has(eventId)) await closeSession(eventId);
    }
    for (const job of jobs) {
      let s = sessions.get(job.eventId);
      if (s && s.output.closed) { await closeSession(job.eventId); s = null; } // 切れていたら開き直す
      if (!s) {
        try {
          const output = await media.openOutput({ url: urlOf(job.room.url), token: job.room.token, video });
          s = { output, sources: new Set() };
          sessions.set(job.eventId, s);
          solved(job.eventId);
          log(`[${job.eventId}] 変換を始めます（送出先 ${job.room.name}）`);
        } catch (e) {
          problem(job.eventId, `[${job.eventId}] 送出先へ接続できません: ${e.message}（再試行を続けます）`);
          continue;
        }
      }
      const want = new Map(job.sources.map((x) => [x.id, x]));
      for (const id of Array.from(s.sources)) {
        const gone = !want.has(id);
        const broken = !gone && typeof s.output.failed === 'function' && s.output.failed(id);
        if (gone || broken) {
          s.sources.delete(id);
          try { await s.output.removeSource(id); } catch (e) { log(`[${job.eventId}] ${id} の停止でエラー: ${e.message}`); }
          log(`[${job.eventId}] − ${id}${broken ? '（切断。つなぎ直します）' : ''}`);
        }
      }
      for (const [id, src] of want) {
        if (s.sources.has(id)) continue;
        try {
          await s.output.addSource({ id, url: urlOf(job.room.url), token: src.token });
          s.sources.add(id);
          solved(`${job.eventId}/${id}`);
          log(`[${job.eventId}] ＋ ${id}`);
        } catch (e) {
          problem(`${job.eventId}/${id}`, `[${job.eventId}] ${id} を受信できません: ${e.message}（再試行を続けます）`);
        }
      }
    }
  }

  /** 応答を反映する（前の反映が終わってから順に行う）。 */
  function apply(resp) {
    running = running.then(() => applyNow(resp)).catch((e) => log(`反映のエラー: ${e.message}`));
    return running;
  }

  function stopAll() {
    running = running.then(async () => { for (const id of Array.from(sessions.keys())) await closeSession(id); });
    return running;
  }

  function snapshot() {
    const out = {};
    for (const [id, s] of sessions) out[id] = Array.from(s.sources).sort();
    return out;
  }

  return { apply, stopAll, snapshot };
}
