'use strict';
// Stream Deck（および一般の USB HID 機器）の動作確認（WebHID）。
// サーバには一切アクセスしない。機器の素性（vendorId / productId / レポート構成）を表示し、
// 生の入力レポートをライブ表示する。キーやダイヤルを操作して、どのバイトが変わるかを見るためのもの。
// CSP（script-src 'self'）に合わせ、インライン JS・インラインハンドラは使わず、この外部ファイルに置く。

const $ = (id) => document.getElementById(id);
const hex2 = (n) => n.toString(16).padStart(2, '0');
const hex4 = (n) => '0x' + Number(n).toString(16).padStart(4, '0');

// 新しい行を上に積む（最新が上）。textContent のみ使用（innerHTML は使わない）。
function log(msg, cls) {
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = msg;
  const box = $('log');
  box.prepend(line);
}

const statusEl = $('status');
if (!('hid' in navigator)) {
  statusEl.textContent = 'この環境では WebHID が使えません。Chrome か Edge（HTTPS または localhost）で開いてください。';
  statusEl.className = 'bad';
} else {
  statusEl.textContent = 'WebHID 利用可。「接続」を押してデバイスを選んでください。';
  statusEl.className = 'ok';
}

// reportId -> 直前のバイト列（変化したバイトを強調するため）
const prev = new Map();
// 既に oninputreport を付けた device を二重登録しない
const wired = new WeakSet();

function dumpReports(label, reports) {
  if (!reports || !reports.length) return;
  for (const r of reports) {
    const items = (r.items || []).map((it) => {
      const count = it.reportCount ?? '?';
      const size = it.reportSize ?? '?';
      let usages = '';
      if (Array.isArray(it.usages) && it.usages.length) usages = ' usage=' + it.usages.map(hex4).join(',');
      else if (it.usageMinimum !== undefined) usages = ` usage=${hex4(it.usageMinimum)}..${hex4(it.usageMaximum)}`;
      return `${count}x${size}bit${usages}`;
    }).join('  |  ');
    log(`    ${label} report #${r.reportId}: ${items || '(items 情報なし)'}`);
  }
}

async function useDevice(device) {
  try {
    if (!device.opened) await device.open();
  } catch (e) {
    log('open に失敗: ' + e.message, 'bad');
    return;
  }
  log('──────── 接続: ' + (device.productName || '(製品名なし)'), 'hdr');
  log(`  vendorId=${hex4(device.vendorId)}   productId=${hex4(device.productId)}`);
  for (const c of device.collections || []) {
    log(`  collection usagePage=${hex4(c.usagePage)} usage=${hex4(c.usage)}`);
    dumpReports('IN  ', c.inputReports);
    dumpReports('OUT ', c.outputReports);
    dumpReports('FEAT', c.featureReports);
  }
  log('  ↓ キーを1つ押す / ダイヤルを1つ回す・押す と、ここに入力レポートが出ます', 'hint');

  if (!wired.has(device)) {
    wired.add(device);
    device.addEventListener('inputreport', (e) => {
      const bytes = new Uint8Array(e.data.buffer);
      const old = prev.get(e.reportId);
      const parts = [];
      for (let i = 0; i < bytes.length; i++) {
        const changed = old && old[i] !== bytes[i];
        parts.push(changed ? `[${hex2(bytes[i])}]` : hex2(bytes[i]));
      }
      prev.set(e.reportId, bytes);
      const t = new Date().toLocaleTimeString();
      log(`${t}  report#${e.reportId} (${bytes.length}B)  ${parts.join(' ')}`, 'rep');
    });
  }
}

async function connect(filters) {
  try {
    const devices = await navigator.hid.requestDevice({ filters });
    if (!devices.length) { log('デバイスが選ばれませんでした', 'dim'); return; }
    for (const d of devices) await useDevice(d);
  } catch (e) {
    log('接続エラー: ' + e.message, 'bad');
  }
}

$('connect-elgato').addEventListener('click', () => connect([{ vendorId: 0x0fd9 }])); // Elgato のベンダーID
$('connect-any').addEventListener('click', () => connect([]));                        // すべての HID 機器から選ぶ
$('list').addEventListener('click', async () => {
  try {
    const devices = await navigator.hid.getDevices();
    if (!devices.length) { log('許可済みのデバイスはありません（まず「接続」で許可してください）', 'dim'); return; }
    for (const d of devices) await useDevice(d);
  } catch (e) {
    log('取得エラー: ' + e.message, 'bad');
  }
});
$('clear').addEventListener('click', () => { $('log').replaceChildren(); prev.clear(); });

if ('hid' in navigator) {
  navigator.hid.addEventListener('disconnect', (e) => log('切断: ' + (e.device.productName || ''), 'dim'));
}
