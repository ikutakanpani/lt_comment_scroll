// 発表ページ（画面共有 → LiveKit で WebRTC publish）。/t/{tenant}/{event}/p/{program}/present
//
// getDisplayMedia で取得した画面を、演目の中継サーバ（LiveKit）へ H.264 で publish する。
// v1 の配信キー（?key=）は廃止。ログインした発表者（その演目）・大会管理者だけがトークンを受け取れる
// （POST /api/livekit/publish-token {programId}。program.publish。W7）。
// 画質（解像度・fps・ビットレート）はトークンの応答の streamQuality（大会 → テナントの設定）で決める。
// 音声は既定で配信しない（映像のみ）。コメントのプレビュー（流れるコメント）は Socket.IO で受ける。
// ※ getDisplayMedia は secure context（https または localhost）必須。
import {
  api, ask, connectSocket, applyTheme, streamQualityPreset, errorMessage, fetchPublishToken, keepScreenOn, loadEvent, pageContext, standaloneIos,
} from './common.js';
import { createDanmaku, pushReflow } from './danmaku.js';
import { Room, RoomEvent, Track, DisconnectReason, supportsAV1, supportsVP9 } from '/vendor/livekit-client.esm.mjs';
// iOS のみ: Safari バックグラウンド切断の延命処理。撤去手順は ios-keepalive.js 冒頭参照。
import { startIosKeepAlive, stopIosKeepAlive } from './ios-keepalive.js';
// 機能2 フォールバック送出（WebCodecs H.264 → WSS → Go サイドカー）。
import { fallbackSupported, startFallbackSender, FALLBACK_MAX_FPS } from './webcodecs-sender.js';
import { initPwa } from './pwa.js';
// 送出コーデック（サーバ合成のトラックのときだけ選べる。自動の優先順＋プルダウン。09 §2.10）
import {
  CODEC_OPTIONS, CODEC_STORE_KEY, codecPublishOptions, decideCodec, encoderText, parseChoice, pickText, probeEncoder, readEncoder,
} from './publish-codec.js';

const ctx = pageContext();
const programId = ctx && ctx.program;

const state = {
  socket: null,
  room: null,        // LiveKit Room（WebRTC 経路）
  sender: null,      // フォールバック送出ハンドル（互換モード経路）
  media: null,       // MediaStream（画面共有）
  live: false,
  quality: streamQualityPreset('standard'),
};

const preview = document.getElementById('p-preview');
const waitBox = document.getElementById('p-wait');
const badge = document.getElementById('p-live');
const statBox = document.getElementById('p-stat');
const startBtn = document.getElementById('p-start');
const stopBtn = document.getElementById('p-stop');
const fallbackToggle = document.getElementById('p-fallback');
const danmaku = createDanmaku(document.getElementById('p-dm'));

// ===== 送出コーデック（サーバ合成のトラックのときだけ。自動の優先順＋プルダウン。09 §2.10）=====
const codecBox = document.getElementById('p-codec');
const codecWrap = document.getElementById('p-codec-wrap');
const codecSel = document.getElementById('p-codec-sel');
// want: 固定で選んだ {codec, hw}（null＝自動）。composed: サーバ合成のトラックか（合成のときだけ選べる）。
// pick: 配信のたびに決めた実際の {codec, hw, probe}。timer: 符号化器の表示の更新。
const codec = { want: null, composed: false, pick: null, timer: null };
function codecSay(text) {
  if (!codecBox) return;
  codecBox.textContent = text || '';
  codecBox.classList.toggle('hidden', !text);
}
/** 端末に覚えた選択（'auto' か「コーデック:ハード/ソフト」）*/
function storedChoice() {
  try { return localStorage.getItem(CODEC_STORE_KEY) || 'auto'; } catch (e) { return 'auto'; }
}
function storeChoice(key) {
  try { localStorage.setItem(CODEC_STORE_KEY, key); } catch (e) { /* 覚えられなくてもよい */ }
}
/** プルダウンを作る（合成のときだけ出す） */
function buildCodecSelect() {
  if (!codecSel || !codecWrap) return;
  codecSel.replaceChildren();
  for (const o of CODEC_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = o.key;
    opt.textContent = o.label;
    codecSel.appendChild(opt);
  }
  codecSel.value = codec.want ? CODEC_OPTIONS.find((o) => o.codec === codec.want.codec && o.hw === codec.want.hw)?.key || 'auto' : 'auto';
}
/** プルダウンを変えた（変更時の処理は main で 1 回だけ付ける。前は作り直すたびに付けていて、開くたび・配信を始めるたびに重なっていた） */
function onCodecChange() {
  const key = codecSel.value;
  storeChoice(key);
  codec.want = parseChoice(key);
  codec.pick = null;
  showCodecProbe(); // 見込みを出し直す（配信中でなければ）
}
/** 合成かどうかで、プルダウンの出し入れをする。composed の判定は配信のたびにも来るので、選んだ値は消さない */
let codecChoiceLoaded = false; // プルダウンの初期値（端末に覚えた値）を読んだか
function applyComposed(composed) {
  codec.composed = !!composed;
  if (codecWrap) codecWrap.classList.toggle('hidden', !codec.composed);
  if (!codec.composed) { codec.want = null; return; } // 合成でないときは H.264 に固定
  if (!codecSel) return;
  // 初期値は端末に覚えた値。2 回目からは、いまの選択を保つ（選択肢も 1 回だけ作る）
  if (!codecChoiceLoaded) {
    codecChoiceLoaded = true;
    codec.want = parseChoice(storedChoice());
    buildCodecSelect();
  }
}
/** この端末（ブラウザ）が、そのコーデックで送れるか（送れなければ H.264 で送る） */
function canPublish(c) {
  if (c === 'av1') return supportsAV1();
  if (c === 'vp9') return supportsVP9();
  return true;
}
/** この端末が送れないコーデックは、probe の前に false にする（Safari の AV1 など） */
async function probeOne(c, quality) {
  if (!canPublish(c)) return { supported: false, smooth: null, hw: null };
  return probeEncoder(c, quality);
}
/** 送るコーデックを決める（配信の前。publish-codec.js の decideCodec。合成でないときは H.264 に固定） */
const decide = () => decideCodec({ composed: codec.composed, want: codec.want, probe: probeOne, quality: state.quality });
/** 配信の前: 何で送るか（自動の結果・固定の見込み）を出す */
async function showCodecProbe() {
  if (!codec.composed) { codecSay(''); return; }
  if (state.live && state.room) return; // 配信中は、実際の符号化器の表示を上書きしない
  const picked = await decide();
  if (state.live && state.room) return; // 聞いている間に配信が始まった
  codecSay(pickText(picked));
}
/** 配信中: 実際に使われている符号化器を、数秒ごとに出す */
function watchEncoder(publication) {
  clearInterval(codec.timer);
  if (!codec.composed || !publication || !publication.track || typeof publication.track.getRTCStatsReport !== 'function') return;
  const tick = async () => {
    try {
      const info = readEncoder(await publication.track.getRTCStatsReport());
      if (state.live && state.room) codecSay(encoderText(info, codec.pick ? codec.pick.probe : null));
    } catch (e) { /* 次の回で */ }
  };
  codec.timer = setInterval(tick, 3000);
  tick();
}
function stopWatchEncoder() {
  clearInterval(codec.timer);
  codec.timer = null;
  if (codec.composed) showCodecProbe(); // 合成のトラックなら、配信の前の表示に戻す
}

function setLive(liveFlag, note) {
  state.live = liveFlag;
  badge.textContent = liveFlag ? '● LIVE' : '停止中';
  badge.classList.toggle('on', !!liveFlag);
  startBtn.classList.toggle('hidden', liveFlag);
  stopBtn.classList.toggle('hidden', !liveFlag);
  statBox.textContent = note || '';
}

// ===== 配信開始・停止 =====
async function start() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    alert('このブラウザは画面共有に対応していません（https でのアクセスが必要です）。');
    return;
  }

  // 配信トークンを取得（ログインと権限をサーバで判定。中継サーバの API Secret はサーバ内だけ）
  let conn;
  try {
    conn = await fetchPublishToken(programId);
  } catch (e) {
    alert(e.code === 'FORBIDDEN' ? 'この演目を配信する権限がありません（大会が終了している場合も配信できません）。' : errorMessage(e.code));
    return;
  }

  // 互換モード（WebRTC を使わない）判定。環境が WebCodecs 送出に対応していなければ中止。
  // 送り先（サイドカー）は演目の中継サーバの「互換モードの受け口」（無いサーバでは使えない。07 §10）
  const useFallback = !!(fallbackToggle && fallbackToggle.checked);
  if (useFallback && !fallbackSupported()) {
    alert('この端末は互換モード（WebCodecs H.264 送出）に対応していません。Chrome / Edge をご利用ください。');
    return;
  }
  if (useFallback && !conn.fallbackUrl) {
    showCompat(false);
    alert('この演目の中継サーバは互換モードに対応していません。通常の配信を使ってください。');
    return;
  }

  // 画質は大会 → テナントの設定（トークンの応答に入る）
  state.quality = streamQualityPreset(conn.streamQuality);
  const q = state.quality;

  // サーバ合成のトラックのときだけ、送出コーデックを選べる（09 §2.10）。合成でなければ H.264 に固定
  applyComposed(conn.composed);

  let media;
  try {
    media = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: q.fps, width: { ideal: q.width }, height: { ideal: q.height } },
      audio: useFallback ? false : !!conn.publishAudio, // 互換モードは映像のみ
    });
  } catch (e) {
    return; // ユーザーが共有選択をキャンセル
  }
  // 送るコーデックを決める（自動の優先順・固定の上書き・合成でないときは H.264）。画面共有の許可（getDisplayMedia）は
  // ボタンを押した直後でないと断られることがあるので、ブラウザへの問い合わせは許可の後で行う
  if (!useFallback) codec.pick = await decide();

  // ===== 互換モード（WebCodecs H.264 → WSS → Go サイドカー）=====
  if (useFallback) {
    try {
      const videoTrack = media.getVideoTracks()[0];
      state.sender = await startFallbackSender(videoTrack, conn, q, {
        onClose: (reason) => { if (state.live) teardown(reason); },
      });
    } catch (e) {
      media.getTracks().forEach((t) => t.stop());
      alert(e && e.message ? `互換モードの開始に失敗しました（${e.message}）` : '互換モードの開始に失敗しました。');
      return;
    }
    state.media = media;
    preview.srcObject = media;
    waitBox.classList.add('hidden');
    // 互換モードは解像度固定(プリセット値)・fps 上限(FALLBACK_MAX_FPS)・固定ビットレート。
    // プリセット表記(24fps/Mbps 等)は実挙動と異なるため互換モード専用の表記にする。
    const compatFps = Math.min(q.fps, FALLBACK_MAX_FPS);
    setLive(true, `配信中 [互換モード] ${q.width}×${q.height}・${compatFps}fps固定`);
    if (codec.composed) codecSay('送出コーデック: 互換モードは H.264 だけです');
    media.getVideoTracks()[0].addEventListener('ended', () => stop());
    return;
  }

  // ===== 通常モード（LiveKit WebRTC publish）=====
  const room = new Room();
  bindRoomEvents(room);
  let publication = null;
  try {
    await room.connect(conn.url, conn.token);
    const videoTrack = media.getVideoTracks()[0];
    videoTrack.contentHint = 'motion'; // 動画も含むため動き優先（解像度は維持）。VP9・AV1 は livekit-client がどのみち motion にする
    const encoding = { maxBitrate: q.maxBitrate, maxFramerate: q.fps };
    publication = await room.localParticipant.publishTrack(videoTrack, {
      name: 'screen',
      source: Track.Source.ScreenShare,
      // 送出コーデック: decide() が決めたもの（合成のときは自動/固定、合成でなければ H.264）。合成のときは予備を付けない
      ...codecPublishOptions(codec.pick ? codec.pick.codec : 'h264', { composed: codec.composed }),
      videoEncoding: encoding,
      // 画面共有の送出の上限は、こちら（screenShareEncoding）で決まる。videoEncoding はカメラ用で、画面共有には使われない。
      // 渡していなかったので、画質のプリセット（6 Mbps・24 fps など）が効かず、部品の既定（2.5 Mbps・15 fps）で送っていた
      // （2026-12-07 に見つけた。実物のブラウザで、渡す前 2.5 Mbps・15 fps → 渡した後 6 Mbps・24 fps を確かめた）
      screenShareEncoding: encoding,
      degradationPreference: 'maintain-resolution',
      simulcast: false,
    });
    if (conn.publishAudio && media.getAudioTracks()[0]) {
      await room.localParticipant.publishTrack(media.getAudioTracks()[0], { source: Track.Source.ScreenShareAudio });
    }
  } catch (e) {
    media.getTracks().forEach((t) => t.stop());
    try { await room.disconnect(); } catch (_) { /* ignore */ }
    alert('配信の開始に失敗しました。');
    return;
  }

  state.room = room;
  state.media = media;
  preview.srcObject = media;
  waitBox.classList.add('hidden');
  setLive(true, `配信中 [${q.label}] ${q.width}×${q.height}`);
  watchEncoder(publication); // 合成のトラックのときだけ、実際の符号化器を出す
  startIosKeepAlive(); // iOS 以外では内部で無効化される（タップの中で始めていれば何もしない）
  // ブラウザ側の「共有を停止」ボタンにも追従する
  media.getVideoTracks()[0].addEventListener('ended', () => stop());
}

function bindRoomEvents(room) {
  room.on(RoomEvent.Disconnected, (reason) => {
    // 自分で止めた（teardown が先に state.room を外す）ときの切断は扱わない（「配信を停止しました」のままにする）
    if (!state.live || state.room !== room) return;
    if (reason === DisconnectReason.DUPLICATE_IDENTITY) {
      teardown('別の端末が配信を開始したため停止しました');
    } else {
      teardown('中継サーバから切断されました');
    }
  });
}

async function teardown(note) {
  stopIosKeepAlive();
  const sender = state.sender;
  state.sender = null;
  if (sender) { try { sender.stop(); } catch (e) { /* ignore */ } }
  if (state.media) state.media.getTracks().forEach((t) => t.stop());
  state.media = null;
  const room = state.room;
  state.room = null;
  if (room) { try { await room.disconnect(); } catch (e) { /* ignore */ } }
  preview.srcObject = null;
  waitBox.classList.remove('hidden');
  stopWatchEncoder();
  setLive(false, note);
}

// 発表者が自分で止めた（「配信停止」・ブラウザの「共有を停止」。通常の配信も互換モードも）。切る前に LT へ知らせる
// （2026-12-07。09 §7.17: 会場の画面は、映像が途切れても最後の絵を残す。自分で止めたときだけは、今までどおり待機の表示に
// してもらう）。知らせを待つのは 1 秒まで（届かなくても止める。そのときは、画面には最後の絵が残る）。
// 中継サーバから切られた・別の端末が配信を始めた・ページを閉じた、では知らせない（teardown を直接呼ぶ）
const STOP_NOTICE_WAIT_MS = 1000;
let stopping = false;
async function stop() {
  if (stopping) return;
  if (state.live) {
    stopping = true;
    const told = api('/api/livekit/publish-stopped', { method: 'POST', body: { programId } }).catch(() => {});
    await Promise.race([told, new Promise((r) => setTimeout(r, STOP_NOTICE_WAIT_MS))]);
    stopping = false;
  }
  teardown('配信を停止しました');
}

// ===== 題名・説明の編集（発表者。テナント → 大会 → 演目の設定が「できる」のときだけ。04 §4.6）=====
const edit = {
  box: document.getElementById('p-edit'),
  open: document.getElementById('p-edit-open'),
  form: document.getElementById('p-edit-form'),
  title: document.getElementById('p-edit-title'),
  desc: document.getElementById('p-edit-desc'),
  msg: document.getElementById('p-edit-msg'),
  program: null, // {id, title, description}（GET …/own）
};
const ownUrl = () => `${ctx.apiBase}/programs/${encodeURIComponent(programId)}/own`;

function setTitle(title) {
  document.getElementById('p-title').textContent = `${title}（発表）`;
}

function editSay(text, bad = false) {
  edit.msg.textContent = text || '';
  edit.msg.classList.toggle('hidden', !text);
  edit.msg.classList.toggle('warn-text', !!bad);
}

function closeEdit() {
  edit.form.classList.add('hidden');
  edit.open.classList.remove('hidden');
}

/** 編集できるか（設定とロール）と、いまの題名・説明を読む。できなければ欄ごと隠す */
async function loadOwn() {
  try {
    const r = await api(ownUrl());
    edit.program = r.program;
    edit.box.classList.toggle('hidden', !r.editable);
  } catch (e) {
    edit.box.classList.add('hidden');
  }
}

function bindEdit() {
  edit.open.addEventListener('click', () => {
    edit.title.value = edit.program ? edit.program.title : '';
    edit.desc.value = edit.program ? edit.program.description : '';
    edit.form.classList.remove('hidden');
    edit.open.classList.add('hidden');
    editSay('');
    edit.title.focus();
  });
  document.getElementById('p-edit-cancel').addEventListener('click', () => { closeEdit(); editSay(''); });
  edit.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = edit.title.value.trim();
    if (!title) { editSay('題名を入れてください。', true); return; }
    try {
      const r = await api(ownUrl(), { method: 'PATCH', body: { title, description: edit.desc.value } });
      edit.program = r.program;
      setTitle(r.program.title);
      closeEdit();
      editSay('保存しました。');
    } catch (err) {
      // 途中で「できない」に変わった・大会が終了した: 欄を閉じて理由を出す
      if (err.code === 'PRESENTER_EDIT_OFF' || err.status === 403) { closeEdit(); edit.open.classList.add('hidden'); }
      editSay(err.message || errorMessage(err.code), true);
    }
  });
}

// 会場の状態（自分の演目のトラックでいま表示中の演目）。出番が分かるように上に出す（09 §2.10）
function renderOnAir(onAir) {
  const pillEl = document.getElementById('p-onair');
  if (!onAir) { pillEl.textContent = '会場: 待機中'; pillEl.className = 'pill'; return; }
  if (onAir.id === programId) { pillEl.textContent = '会場: あなたの演目を表示中'; pillEl.className = 'pill visible'; return; }
  pillEl.textContent = `会場: 「${onAir.title}」を表示中`;
  pillEl.className = 'pill';
}

async function joinTrack() {
  const t = await ask(state.socket, 'track:join', { trackId: state.trackId });
  if (!t.error) renderOnAir(t.onAir);
}

// ===== Socket（コメントのプレビュー・会場の状態）=====
function bindSocket() {
  const s = state.socket;
  s.on('connect', async () => {
    ask(s, 'program:join', { programId });
    await ask(s, 'event:join', { eventId: state.eventId });
    await joinTrack();
  });
  s.on('track:on-air', (x) => { if (x && x.trackId === state.trackId) renderOnAir(x.program || null); });
  // 自分の演目がほかのトラックへ移されたら、そのトラックの状態を見る。題名がほかの画面で変わったら、上の題名も変える
  s.on('program:update', (p) => {
    if (!p || p.id !== programId) return;
    if (typeof p.title === 'string') {
      setTitle(p.title);
      if (edit.program) Object.assign(edit.program, { title: p.title, description: typeof p.description === 'string' ? p.description : edit.program.description });
    }
    if (p.trackId && p.trackId !== state.trackId) { state.trackId = p.trackId; joinTrack(); }
  });
  // 会場のコメントを発表ページにも流す（視聴者と同じ見え方の確認用）
  s.on('comment:new', (c) => { if (c && c.programId === programId) danmaku.push(c.body); });
  // リアクション・モデレーターの操作による再表示も、視聴者と同じ強調表示で流す
  s.on('comment:reflow', (p) => { if (p && p.programId === programId) pushReflow(danmaku, p); });
  s.on('program:removed', (p) => { if (p && p.programId === programId) document.getElementById('p-title').textContent = 'この演目は削除されました'; });
}

// 互換モードの切替は、演目の中継サーバに互換モードの受け口があるときだけ出す（07 §10）
function showCompat(available) {
  const wrap = document.getElementById('p-fallback-wrap');
  if (wrap) wrap.classList.toggle('hidden', !available);
  if (!available && fallbackToggle) fallbackToggle.checked = false;
}

// 開いたときに 1 度トークンを取り、配信できるか（権限・中継サーバ）と互換モードの受け口を確かめる
// （配信の開始ではもう一度取る）
async function prepare() {
  try {
    const conn = await fetchPublishToken(programId);
    showCompat(!!conn.fallbackUrl);
    // 画質の設定が分かった: 送出コーデックの見込みを、その大きさ・コマ数で聞き直す
    if (!state.live) { state.quality = streamQualityPreset(conn.streamQuality); applyComposed(conn.composed); showCodecProbe(); }
  } catch (e) {
    showCompat(false);
    statBox.textContent = e.code === 'FORBIDDEN' ? 'この演目を配信する権限がありません。' : errorMessage(e.code);
  }
}

// ===== 起動 =====
async function main() {
  applyTheme();
  initPwa({ live: true }); // 配信中に勝手に読み直さない（案内だけ）
  if (!programId) { document.getElementById('p-title').textContent = '演目が指定されていません'; return; }
  // 開始の処理の間は押せない（続けて押すと 2 本の配信が走り、片方の画面の取り込みが残る）
  startBtn.addEventListener('click', async () => {
    if (state.starting || state.live) return;
    state.starting = true;
    startBtn.disabled = true;
    // iOS: バックグラウンドの延命（無音の再生）は、このタップの中で始める（2026-11-30）。iOS は play() をタップの中でないと
    // 断るので、配信が始まった後に始めると次のタップ待ちになり、すぐほかのアプリへ切り替える（ホーム画面のアプリなど）と止められる
    startIosKeepAlive();
    try { await start(); } finally {
      state.starting = false;
      startBtn.disabled = false;
      if (!state.live) stopIosKeepAlive(); // 始められなかった・取りやめた
    }
  });
  stopBtn.addEventListener('click', stop);
  // 互換モードは Chromium 系（WebCodecs + MediaStreamTrackProcessor）のみ。非対応なら無効化。
  if (fallbackToggle && !fallbackSupported()) {
    fallbackToggle.checked = false;
    fallbackToggle.disabled = true;
    const wrap = document.getElementById('p-fallback-wrap');
    if (wrap) wrap.title = 'この端末は互換モードに対応していません（Chrome / Edge 必須）';
  }

  // iPhone・iPad のホーム画面のアプリ: Safari での配信を案内する（09 §4.6。2026-11-30 実機で、Safari なら裏でも続くと確かめた）
  if (standaloneIos()) {
    document.getElementById('p-ios-note').classList.remove('hidden');
    document.getElementById('p-ios-copy').addEventListener('click', async (e) => {
      const b = e.currentTarget;
      try {
        await navigator.clipboard.writeText(location.href);
        b.textContent = 'コピーしました（Safari に貼り付けて開いてください）';
      } catch (err) {
        window.prompt('この URL を Safari に貼り付けて開いてください', location.href);
      }
    });
  }

  // 戻る: 「あなたの発表」（ホーム）。配信中は確かめる（この画面を離れると配信が止まる）
  const back = document.getElementById('p-back');
  back.setAttribute('href', `/t/${encodeURIComponent(ctx.tenant)}#h-mine-box`);
  back.addEventListener('click', (e) => {
    if (state.live && !confirm('配信中です。この画面を離れると配信が止まります。離れますか？')) e.preventDefault();
  });

  try {
    const detail = await loadEvent(ctx);
    const program = detail.programs.find((p) => p.id === programId);
    if (!program) throw new Error('not found');
    setTitle(program.title);
    document.title = `${program.title} — 発表 — ${detail.event.title}`;
    state.eventId = detail.event.id;
    state.trackId = program.trackId;
    const t = detail.tracks.find((x) => x.id === program.trackId);
    if (t) renderOnAir(t.onAirProgramId ? (detail.programs.find((x) => x.id === t.onAirProgramId) || { id: t.onAirProgramId, title: '…' }) : null);
  } catch (e) {
    document.getElementById('p-title').textContent = '演目が見つかりません';
    return;
  }
  bindEdit();
  loadOwn(); // 題名・説明の編集（できるときだけ出す）
  // 送出コーデック: 合成のトラックなら、配信の前にプルダウンを出す（合成のときだけ選べる。09 §2.10）。合成かどうかは、
  // prepare() が開いたときに取るトークンの応答（composed）で分かる。変更時の処理は、ここで 1 回だけ付ける
  if (codecSel) codecSel.addEventListener('change', onCodecChange);
  keepScreenOn(); // 発表の間は画面を消さない
  state.socket = connectSocket();
  bindSocket();
  prepare();
}

main();
