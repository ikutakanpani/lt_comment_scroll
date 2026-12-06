// サーバ管理の「メトリクス」（LT サーバと中継サーバの、いまの状態と直近 1 時間の推移）。仕様: doc/v2/07_media_servers.md §18.4
//   値は GET /api/sys/metrics（LT のメモリにある分だけ。保存はしていない）。開いている間だけ、採取の間隔で読み直す。
//   1 つの値に 1 つの図（目盛りは 1 本）。CPU・メモリは 0〜100 % の固定、ほかは 0 から最大値まで。
//   ネットワークだけ受信と送信の 2 本（凡例つき）。図の上に指を置くと、その時刻の値を出す。カードごとに表でも見られる。
import { api, el } from './common.js';
import { pill, statusPill } from './admin-kit.js';

const SVG = 'http://www.w3.org/2000/svg';
const W = 300; // 図の中の座標（表示の幅には伸び縮みで合わせる）
const H = 64;
const PAD = 3;
const HIGH = 90; // CPU・メモリの「高い」の目安（%）

const svg = (tag, attrs = {}) => {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
};
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// ---- 値の書き方 ----
const fmtPct = (v) => (isNum(v) ? `${v.toFixed(1)} %` : '—');
const fmtInt = (v) => (isNum(v) ? String(Math.round(v)) : '—');
function fmtBytes(v) {
  if (!isNum(v)) return '—';
  const gib = v / 2 ** 30;
  return gib >= 1 ? `${gib.toFixed(1)} GiB` : `${Math.round(v / 2 ** 20)} MiB`;
}
function fmtBps(v) {
  if (!isNum(v)) return '—';
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)} Gbps`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)} Mbps`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(0)} kbps`;
  return `${Math.round(v)} bps`;
}
const fmtClock = (sec) => new Date(sec * 1000).toLocaleTimeString('ja-JP', { hour12: false });
function fmtUptime(sec) {
  if (!isNum(sec)) return '—';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d) return `${d} 日 ${h} 時間`;
  if (h) return `${h} 時間 ${m} 分`;
  return `${m} 分`;
}
/** 図の上の端の値（1・2・5 × 10^n のうち、最大値以上で最も小さいもの） */
function niceMax(max, floor) {
  const target = Math.max(max, floor);
  const pow = 10 ** Math.floor(Math.log10(target));
  for (const k of [1, 2, 5, 10]) if (k * pow >= target) return k * pow;
  return 10 * pow;
}

/**
 * 1 つの値の札（いまの値＋直近の折れ線）。
 * @param {{ label: string, lines: Array<{key: string, name?: string, color: 1|2}>, format: (v: number|null) => string,
 *           fixedMax?: number, floor?: number, formatMax?: (v: number) => string }} def
 */
function tile(def) {
  const value = el('div', { class: 'mt-value' });
  const sub = el('div', { class: 'mt-sub muted' });
  const chart = svg('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', class: 'mt-svg', 'aria-hidden': 'true' });
  chart.appendChild(svg('line', { x1: 0, x2: W, y1: H - PAD, y2: H - PAD, class: 'mt-base' }));
  chart.appendChild(svg('line', { x1: 0, x2: W, y1: PAD, y2: PAD, class: 'mt-grid' }));
  const paths = def.lines.map((l) => chart.appendChild(svg('path', { class: `mt-line mt-s${l.color}`, d: '' })));
  const cross = chart.appendChild(svg('line', { y1: 0, y2: H, class: 'mt-cross hidden' }));
  const tip = el('div', { class: 'mt-tip hidden', attrs: { role: 'status' } });
  const plot = el('div', { class: 'mt-plot' }, [chart, tip]);
  const maxLabel = el('span', { class: 'mt-max' });
  const axis = el('div', { class: 'mt-axis muted' }, [el('span', { class: 'mt-from' }), maxLabel, el('span', { text: 'いま' })]);
  const multi = def.lines.length > 1; // 2 本の線の札は、値の行が凡例を兼ねる（線の色の印＋名前＋値）
  const node = el('div', { class: `mt-tile${multi ? ' mt-multi' : ''}` }, [el('div', { class: 'mt-label', text: def.label }), value, sub, plot, axis]);
  let last = null; // 最後に描いたもの（指を置いたときに引く）

  function hover(clientX) {
    if (!last || !last.t.length) return;
    const box = plot.getBoundingClientRect();
    const ratio = box.width > 0 ? Math.min(Math.max((clientX - box.left) / box.width, 0), 1) : 1;
    const at = last.from + ratio * last.span;
    let i = 0;
    for (let k = 1; k < last.t.length; k += 1) if (Math.abs(last.t[k] - at) < Math.abs(last.t[i] - at)) i = k;
    const x = ((last.t[i] - last.from) / last.span) * W;
    cross.setAttribute('x1', x);
    cross.setAttribute('x2', x);
    cross.classList.remove('hidden');
    const parts = def.lines.map((l) => `${l.name ? `${l.name} ` : ''}${def.format(last.cols[l.key][i])}`);
    tip.textContent = `${fmtClock(last.t[i])}　${parts.join('・')}`;
    tip.classList.remove('hidden');
    tip.style.left = `${Math.min(Math.max((x / W) * 100, 18), 82)}%`;
  }
  const leave = () => { cross.classList.add('hidden'); tip.classList.add('hidden'); };
  plot.addEventListener('pointermove', (e) => hover(e.clientX));
  plot.addEventListener('pointerdown', (e) => hover(e.clientX));
  plot.addEventListener('pointerleave', leave);

  return {
    node,
    /**
     * @param {{ series: object, nowSec: number, windowSec: number, text?: string, parts?: string[], subText?: string, high?: boolean, missing?: string }} d
     *   text: いまの値（線が 1 本の札）。parts: 線ごとのいまの値（線が 2 本の札）
     */
    update(d) {
      const t = d.series.t || [];
      const from = d.nowSec - d.windowSec;
      const cols = Object.fromEntries(def.lines.map((l) => [l.key, d.series[l.key] || []]));
      let peak = 0;
      for (const l of def.lines) for (const v of cols[l.key]) if (isNum(v) && v > peak) peak = v;
      const max = def.fixedMax || niceMax(peak, def.floor || 1);
      def.lines.forEach((l, li) => {
        let path = '';
        let pen = false;
        cols[l.key].forEach((v, i) => {
          if (!isNum(v) || t[i] < from) { pen = false; return; }
          const x = ((t[i] - from) / d.windowSec) * W;
          const y = PAD + (1 - Math.min(v / max, 1)) * (H - PAD * 2);
          path += `${pen ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
          pen = true;
        });
        paths[li].setAttribute('d', path);
      });
      last = { t, cols, from, span: d.windowSec };
      value.replaceChildren(...(multi
        ? def.lines.map((l, i) => el('span', { class: 'mt-key' }, [
          el('i', { class: `mt-sw mt-s${l.color}` }), el('span', { class: 'mt-name', text: l.name }), el('span', { class: 'mt-num', text: d.parts[i] }),
        ]))
        : [el('span', { class: 'mt-num', text: d.text }), d.high ? pill('⚠ 高い', 'warn') : null].filter(Boolean)));
      sub.textContent = d.missing || d.subText || '';
      node.classList.toggle('mt-missing', !!d.missing);
      maxLabel.textContent = `上端 ${(def.formatMax || def.format)(max)}`;
      axis.querySelector('.mt-from').textContent = `${Math.round(d.windowSec / 60)} 分前`;
      node.setAttribute('aria-label', `${def.label} ${multi ? def.lines.map((l, i) => `${l.name} ${d.parts[i]}`).join('・') : d.text}`);
    },
  };
}

/** 「数値で見る」: 5 分ごとの表（新しい順） */
function tableOf(columns, series, stepSec) {
  const t = series.t || [];
  const every = Math.max(Math.round(300 / stepSec), 1);
  const rows = [];
  for (let i = t.length - 1; i >= 0 && rows.length < 13; i -= every) rows.push(i);
  return el('table', { class: 'mt-table' }, [
    el('thead', {}, el('tr', {}, [el('th', { text: '時刻' }), ...columns.map((c) => el('th', { text: c.label }))])),
    el('tbody', {}, rows.map((i) => el('tr', {}, [
      el('td', { text: fmtClock(t[i]) }),
      ...columns.map((c) => el('td', { text: c.format((series[c.key] || [])[i]) })),
    ]))),
  ]);
}

function card(title) {
  const pills = el('span', { class: 'mt-pills' });
  const note = el('p', { class: 'mt-note muted' });
  const tiles = el('div', { class: 'mt-tiles' });
  const tableBox = el('div');
  const details = el('details', { class: 'mt-details' }, [el('summary', { text: '数値で見る（5 分ごと）' }), tableBox]);
  const node = el('section', { class: 'mt-card' }, [
    el('h2', { class: 'mt-title' }, [el('span', { text: title }), pills]), note, tiles, details,
  ]);
  return { node, pills, note, tiles, tableBox };
}

const PCT = { format: fmtPct, fixedMax: 100, formatMax: (v) => `${v} %` };

function ltCard() {
  const c = card('LT サーバ');
  const cpu = tile({ label: 'CPU（機械全体）', lines: [{ key: 'cpu', color: 1 }], ...PCT });
  const mem = tile({ label: 'メモリ', lines: [{ key: 'mem', color: 1 }], ...PCT });
  const conns = tile({ label: '接続数（開いている画面）', lines: [{ key: 'conns', color: 1 }], format: fmtInt, floor: 5 });
  c.tiles.append(cpu.node, mem.node, conns.node);
  return {
    node: c.node,
    update(data, meta) {
      const cur = data.current;
      const base = { series: data.series, nowSec: meta.nowSec, windowSec: meta.windowSec };
      if (!cur) {
        c.note.textContent = '採取を始めたところです。最初の値は 10 秒ほどで出ます。';
        for (const x of [cpu, mem, conns]) x.update({ ...base, text: '—' });
        return;
      }
      c.note.textContent = `稼働 ${fmtUptime(cur.uptimeSec)}・LT のプロセス: CPU ${fmtPct(cur.procCpu)}（1 コアに対して）・メモリ ${fmtBytes(cur.rss)}`;
      cpu.update({ ...base, text: fmtPct(cur.cpu), subText: `${cur.cores} コア・負荷（1 分）${isNum(cur.load1) ? cur.load1.toFixed(1) : '—'}`, high: cur.cpu >= HIGH });
      mem.update({ ...base, text: fmtPct(cur.mem), subText: `使用 ${fmtBytes(cur.memTotal - cur.memAvailable)} / ${fmtBytes(cur.memTotal)}`, high: cur.mem >= HIGH });
      conns.update({ ...base, text: fmtInt(cur.conns.total), subText: `利用者 ${cur.conns.user}・ゲスト ${cur.conns.guest}・デバイス ${cur.conns.device}` });
      c.tableBox.replaceChildren(tableOf([
        { key: 'cpu', label: 'CPU', format: fmtPct }, { key: 'mem', label: 'メモリ', format: fmtPct }, { key: 'conns', label: '接続数', format: fmtInt },
      ], data.series, meta.stepSec));
    },
  };
}

function serverCard(name) {
  const c = card(`中継サーバ: ${name}`);
  c.note.remove(); // 中継サーバのカードには説明文を置かない
  const cpu = tile({ label: 'CPU（機械全体）', lines: [{ key: 'cpu', color: 1 }], ...PCT });
  const mem = tile({ label: 'メモリ', lines: [{ key: 'mem', color: 1 }], ...PCT });
  const net = tile({
    label: 'ネットワーク', lines: [{ key: 'rx', name: '受信', color: 1 }, { key: 'tx', name: '送信', color: 2 }], format: fmtBps, floor: 1e6,
  });
  const conns = tile({ label: '接続数（参加者）', lines: [{ key: 'conns', color: 1 }], format: fmtInt, floor: 5 });
  c.tiles.append(cpu.node, mem.node, net.node, conns.node);
  // GPU（サーバ合成の合成プログラムが報告している中継サーバだけ。報告が来たら札を足す。07 §18.5）
  let gpu = null;
  return {
    node: c.node,
    update(s, meta) {
      const cur = s.current;
      const base = { series: s.series, nowSec: meta.nowSec, windowSec: meta.windowSec };
      c.pills.replaceChildren(...[
        statusPill('server', s.status),
        s.up === null ? null : pill(s.up ? '応答あり' : '応答なし', s.up ? 'visible' : 'warn'),
        pill(`配信中 ${s.live} 件`),
      ].filter(Boolean));
      // 機械の状態（縮小変換プログラムの報告）が無いときは、札の中に短く書くだけ（カードに説明文は出さない。利用者の依頼）
      let missing = '';
      if (!s.host.reporting) missing = s.host.lastAt ? `報告なし（最後 ${fmtClock(Math.round(s.host.lastAt / 1000))}）` : '報告なし';
      cpu.update({ ...base, text: fmtPct(cur.cpu), subText: s.host.cores ? `${s.host.cores} コア` : '', high: cur.cpu >= HIGH, missing });
      mem.update({
        ...base, text: fmtPct(cur.mem), high: cur.mem >= HIGH, missing,
        subText: isNum(cur.memTotal) ? `使用 ${fmtBytes(cur.memTotal - cur.memAvailable)} / ${fmtBytes(cur.memTotal)}` : '',
      });
      net.update({
        ...base, parts: [fmtBps(cur.rx), fmtBps(cur.tx)], missing,
        subText: s.host.netIf && s.host.netIf !== 'all' ? `インターフェース ${s.host.netIf}` : '',
      });
      conns.update({
        ...base, text: fmtInt(cur.conns),
        subText: isNum(cur.rooms) ? `部屋 ${cur.rooms}` : '',
        missing: isNum(cur.conns) ? '' : (s.status === 'disabled' ? '停止中のサーバには聞きません' : '中継サーバから取れません'),
      });
      if (s.gpu && !gpu) {
        gpu = tile({ label: 'GPU', lines: [{ key: 'gpu', name: '全体', color: 1 }, { key: 'gpuEnc', name: '符号化', color: 2 }], ...PCT });
        c.tiles.append(gpu.node);
      }
      if (gpu) {
        const g = s.gpu || { reporting: false, lastAt: null, name: null };
        const sub = [
          g.name,
          isNum(cur.gpuDec) ? `復号 ${fmtPct(cur.gpuDec)}` : null,
          isNum(cur.gpuMemTotal) ? `メモリ ${fmtBytes(cur.gpuMemUsed)} / ${fmtBytes(cur.gpuMemTotal)}` : null,
          isNum(cur.gpuTemp) ? `${cur.gpuTemp}℃` : null,
          isNum(cur.gpuSessions) ? `符号化 ${cur.gpuSessions} 本` : null,
        ].filter(Boolean).join('・');
        gpu.update({
          ...base, parts: [fmtPct(cur.gpu), fmtPct(cur.gpuEnc)], subText: sub, high: cur.gpu >= HIGH,
          missing: g.reporting ? '' : (g.lastAt ? `報告なし（最後 ${fmtClock(Math.round(g.lastAt / 1000))}）` : '報告なし'),
        });
      }
      c.tableBox.replaceChildren(tableOf([
        { key: 'cpu', label: 'CPU', format: fmtPct }, { key: 'mem', label: 'メモリ', format: fmtPct },
        { key: 'rx', label: '受信', format: fmtBps }, { key: 'tx', label: '送信', format: fmtBps }, { key: 'conns', label: '接続数', format: fmtInt },
        ...(gpu ? [{ key: 'gpu', label: 'GPU', format: fmtPct }, { key: 'gpuEnc', label: 'GPU 符号化', format: fmtPct }] : []),
      ], s.series, meta.stepSec));
    },
  };
}

/**
 * @param {HTMLElement} box 置き場所（sys.html の #s-metrics）
 * @param {(text: string, isError?: boolean) => void} say 画面の上の知らせ
 * @returns {{ start: () => void, stop: () => void, refresh: () => Promise<void> }}
 */
export function createMetricsView(box, say) {
  const view = document.defaultView || window;
  const head = el('p', { class: 'mt-head muted' });
  const cards = el('div', { class: 'mt-cards' });
  const root = el('div', { class: 'mt-root' }, [head, cards]);
  let built = ''; // いま並べている中継サーバ（ID と名前）。変わったら並べ直す
  let lt = null;
  let servers = new Map();
  let timer = null;
  let active = false;
  let stepMs = 10000;
  let seq = 0;

  function render(data) {
    const key = data.mediaServers.map((s) => `${s.id}:${s.name}`).join('|');
    if (!lt || key !== built) {
      lt = ltCard();
      servers = new Map(data.mediaServers.map((s) => [s.id, serverCard(s.name)]));
      const none = data.mediaServers.length ? null : el('p', { class: 'muted', text: '中継サーバは登録されていません。' });
      cards.replaceChildren(lt.node, ...[...servers.values()].map((c) => c.node), ...(none ? [none] : []));
      built = key;
    }
    const meta = { nowSec: Math.round(data.now / 1000), windowSec: data.windowSec, stepSec: data.stepSec };
    lt.update(data.lt, meta);
    for (const s of data.mediaServers) servers.get(s.id).update(s, meta);
    head.textContent = `${fmtClock(meta.nowSec)} 時点。${data.stepSec} 秒ごとに更新します。値は直近 ${Math.round(data.windowSec / 60)} 分ぶんだけで、保存はしていません（LT を再起動すると消えます）。`;
  }

  async function refresh() {
    const mine = ++seq;
    try {
      const data = await api('/api/sys/metrics');
      if (mine !== seq) return;
      stepMs = Math.max((data.stepSec || 10) * 1000, 2000);
      if (!root.isConnected) box.replaceChildren(root);
      render(data);
    } catch (e) {
      if (mine !== seq) return;
      if (!root.isConnected) box.replaceChildren(el('p', { class: 'muted', text: 'サーバの状態を読めません。' }));
      say(`サーバの状態を読めません: ${(e && e.message) || '通信の失敗'}`);
    }
  }
  const plan = () => {
    view.clearTimeout(timer);
    timer = active && !document.hidden ? view.setTimeout(async () => { await refresh(); plan(); }, stepMs) : null;
  };
  // タブを隠している間は読まない。戻ったらすぐ読む
  document.addEventListener('visibilitychange', () => {
    if (!active) return;
    if (document.hidden) plan();
    else refresh().then(plan);
  });

  return {
    refresh,
    start() {
      if (active) return;
      active = true;
      refresh().then(plan);
    },
    stop() {
      active = false;
      seq += 1; // 返ってくる途中の応答は捨てる
      view.clearTimeout(timer);
      timer = null;
    },
  };
}
