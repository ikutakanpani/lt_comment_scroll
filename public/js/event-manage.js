// 大会の管理（/t/{tenant}/{event}/manage。大会管理者・テナント管理者）。
// 仕様: doc/v2/09_portal_pwa.md §2.12・§3.2・§3.3、06 §2.5、07 §3〜§4・§16（同時配信の目安）、08 §5（出力デバイスの割当先）
//   大会の情報と設定（注意書き・NG 語の方式・画質・既定の中継サーバの上書き）・会場の参加 QR・中継サーバの見込み、
//   トラック（足す・名前・並び・既定の中継サーバ・削除）、演目（足す・編集・並び・トラック移動・中継サーバ・入力ソース・
//   発表者・削除）、出力デバイスの割当先（トラック追従／演目固定・表示モード）、大会の NG 語。
//   並べ方（09 §3.2）: 大会の情報は見出しで分け、変えたら下の帯で保存する（会場 QR も同じ帯）。トラックは 1 つの枠に、
//   頭の行（設定・「…」）・演目の行（▲▼・編集・発表者・「…」）・「＋ 演目を足す」。開いた欄は読み直しても開き直す。
//   演目の並びと入力ソースは会場コントロールと同じ Socket の操作（programs:reorder・program:set-source）。
//   ほかの画面の変更は Socket で受けて読み直す（入力中・欄を開いているときは「読み直す」の帯を出して待つ）。
//   v1 から戻したもの（2026-12-01）: 演目の「…」の「発表ページを開く」「発表ページの URL をコピー」（v1 は部屋ごとの発表者 URL を
//   開けた・写せた）、演目の行の表示中のコメントの数、発表者モニターの IoT 番号（#16）と状態の文言の取り直し（admin-kit の lcdPoller）。
import { api, applyTheme, ask, connectSocket, el, errorMessage, isEnterKey, pageContext, STREAM_QUALITY_PRESETS } from './common.js';
import {
  btn, clearDrafts, copyText, createBox, DISPLAY_MODES, failText, field, fmtDateTime, fromLocalInput, hasDrafts, input, iotNumberText,
  KIND_LABELS, lcdPoller, lcdStatusNode, listTitle, messenger, pickPerson, pill, restoreDrafts, rowItem, rowList, runner, saveBar, select, statusPill,
  STATUS_LABELS, tabs, tag, textarea, toLocalInput, wireCreateBox,
} from './admin-kit.js';

const ctx = pageContext();
const $ = (id) => document.getElementById(id);
const enc = encodeURIComponent;
const M = (path = '') => `${ctx.apiBase}${path}`;
const say = messenger($('em-msg'));
// open: 開いている欄（'演目ID:e'＝編集・'演目ID:p'＝発表者・'track:ID'＝トラックの設定・'out:ID'＝出力デバイスの割当先）
// addOpen: 「＋ 演目を足す」を開いているトラック
const state = { d: null, devices: [], ngWords: [], socket: null, open: new Set(), addOpen: new Set(), timer: null };
// 書きかけを保つ欄（大会の情報）。保存できたら忘れる。会場 QR（em-qr）も同じ帯で保存する
const INFO_DRAFTS = ['em-ev-title', 'em-ev-starts', 'em-ev-ends', 'em-ev-tz', 'em-ev-desc', 'em-ev-notice', 'em-ev-notice-inherit', 'em-ev-ng',
  'em-ev-quality', 'em-ev-server', 'em-ev-video', 'em-ev-presenter-edit', 'em-ev-badge-presenter', 'em-ev-badge-staff', 'em-ev-badge-guest', 'em-ev-author-id'];
// コメントの印の種類（発表者・運営・ゲスト。09 §7.13）
const BADGE_KINDS = ['presenter', 'staff', 'guest'];
const badgeLabel = (v) => (v ? '付ける' : '付けない');
const infoDirty = () => hasDrafts('em-ev-') || hasDrafts('em-qr');
let infoBar = null; // 大会の情報の「変更があります［保存］［元に戻す］」
let lcd = null; // 発表者モニターの状態の取り直し（5 秒ごと。文言だけを書き換える）
// 一般参加者への映像の公開（07 §17）。選択肢の値: '' ＝上位に従う / on / off
const videoLabel = (v) => (v ? '公開する' : '公開しない（運営と会場の機器だけ）');
const videoValue = (v) => (v === true ? 'on' : v === false ? 'off' : '');
const videoInput = (value) => (value === 'on' ? true : value === 'off' ? false : null);
// 発表者による自分の演目の題名・説明の編集（04 §4.6）。選択肢の値は映像の公開と同じ（'' ＝上位に従う / on / off）
const editLabel = (v) => (v ? 'できる' : 'できない');
/** 大会の実効の値（大会が決めていなければテナント。テナントの既定はできない） */
const eventPresenterEdit = () => {
  const s = state.d.event.settings || {};
  return typeof s.presenterEdit === 'boolean' ? s.presenterEdit : state.d.tenantPresenterEdit === true;
};
/** 大会の実効の値（大会が決めていなければテナント） */
const eventVideo = () => {
  const s = state.d.event.settings || {};
  return typeof s.viewerVideo === 'boolean' ? s.viewerVideo : state.d.tenantViewerVideo !== false;
};

async function load() {
  const [d, dv, ng] = await Promise.all([api(M('/manage')), api(M('/devices')), api(M('/ng-words'))]);
  state.d = d;
  state.devices = dv.devices;
  state.ngWords = ng.ngWords;
  $('em-stale').classList.add('hidden');
  render();
}
const run = runner(say, load);
const call = runner(say, null);

/** 演目の作成・変更の結果を知らせる（目安を超えたら警告を足す。拒否はしない） */
function sayResult(r, okText) {
  if (!r) return;
  const warnings = (r && r.warnings) || [];
  if (warnings.length) say([okText, ...warnings.map((w) => `⚠ ${w.message}`)].join('\n'), true);
  else say(okText, false);
}

const servers = () => state.d.mediaServers;
const serverOpts = () => servers().map((s) => ({
  value: s.id, label: `${s.name}${s.isDefault ? '（テナントの既定）' : ''}${s.status !== 'active' ? `（${STATUS_LABELS.server[s.status]}）` : ''}`,
}));
/** 上位の既定の中継サーバ（大会 → テナントの既定）。無ければ null */
const inheritedServer = () => {
  const id = state.d.event.defaultMediaServerId || (servers().find((s) => s.isDefault) || {}).id;
  return servers().find((s) => s.id === id) || null;
};
/** トラックで新しい演目に使う中継サーバ（トラック → 大会 → テナントの既定。domain/events.js と同じ順）。無ければ null */
/** 中継サーバが替わると配信が切れる演目の確かめ（07 §4） */
const cutConfirm = (list) => `配信中の演目（${list.map((p) => p.title).join('・')}）の配信が切れます。\n発表ページで配信を始め直すと、新しい中継サーバにつながります。続けますか？`;
/** 演目が移った結果（応答の moved・cut） */
const movedText = (r) => `演目 ${r.moved} 件も移しました。${(r.cut || []).length ? `配信中だった ${r.cut.length} 件（${r.cut.join('・')}）は配信が切れました。発表ページで配信を始め直してください。` : ''}`;
const trackServer = (t) => (t.defaultMediaServerId ? servers().find((s) => s.id === t.defaultMediaServerId) || null : inheritedServer());
const inheritLabel = (srv) => `既定に従う（${srv ? `いまは ${srv.name}` : '既定がありません'}）`;
const inputsBound = () => state.devices.filter((d) => d.ioClass === 'input');
const outputs = () => state.devices.filter((d) => d.ioClass === 'output');
const programsOf = (trackId) => state.d.programs.filter((p) => p.trackId === trackId).sort((a, b) => a.sortOrder - b.sortOrder);

function render() {
  // 開いていた欄は、読み直しても開き直す（書きかけは data-draft で戻す）。消えた演目・トラック・デバイスの分は外す
  for (const k of [...state.open]) {
    const alive = k.startsWith('track:') ? state.d.tracks.some((t) => k === `track:${t.id}`)
      : k.startsWith('out:') ? outputs().some((d) => k === `out:${d.id}`)
        : state.d.programs.some((p) => k.startsWith(`${p.id}:`));
    if (!alive) state.open.delete(k);
  }
  const { event } = state.d;
  $('em-title').textContent = `大会の管理 — ${event.title}`;
  document.title = `大会の管理 — ${event.title}`;
  renderInfo();
  renderServers();
  renderTracks();
  renderDevices();
  renderNg();
}

// ===== 大会の情報・会場 QR・中継サーバ =====
function renderInfo() {
  const { event, guestLinks } = state.d;
  const s = event.settings || {};
  $('em-ev-title').value = event.title;
  $('em-ev-desc').value = event.description || '';
  $('em-ev-starts').value = toLocalInput(event.startsAt);
  $('em-ev-ends').value = toLocalInput(event.endsAt);
  $('em-ev-tz').value = event.timezone || 'Asia/Tokyo';
  const inherit = typeof s.posterNotice !== 'string';
  $('em-ev-notice-inherit').checked = inherit;
  $('em-ev-notice').value = inherit ? '' : s.posterNotice;
  $('em-ev-ng').value = s.ngWordMode || '';
  $('em-ev-quality').replaceChildren(el('option', { text: 'テナントの設定に従う', attrs: { value: '' } }),
    ...STREAM_QUALITY_PRESETS.map((p) => el('option', { text: p.label, attrs: { value: p.value } })));
  $('em-ev-quality').value = s.streamQuality || '';
  const tenantDefault = servers().find((x) => x.isDefault);
  $('em-ev-server').replaceChildren(el('option', { text: `テナントの既定に従う（${tenantDefault ? `いまは ${tenantDefault.name}` : '既定がありません'}）`, attrs: { value: '' } }),
    ...serverOpts().map((o) => el('option', { text: o.label, attrs: { value: o.value } })));
  $('em-ev-server').value = event.defaultMediaServerId || '';
  $('em-ev-video').replaceChildren(
    el('option', { text: `テナントに従う（いまは${state.d.tenantViewerVideo !== false ? '公開' : '会場だけ'}）`, attrs: { value: '' } }),
    el('option', { text: videoLabel(true), attrs: { value: 'on' } }),
    el('option', { text: videoLabel(false), attrs: { value: 'off' } }),
  );
  $('em-ev-video').value = videoValue(s.viewerVideo);
  $('em-ev-presenter-edit').replaceChildren(
    el('option', { text: `テナントに従う（いまは${editLabel(state.d.tenantPresenterEdit === true)}）`, attrs: { value: '' } }),
    el('option', { text: editLabel(true), attrs: { value: 'on' } }),
    el('option', { text: editLabel(false), attrs: { value: 'off' } }),
  );
  $('em-ev-presenter-edit').value = videoValue(s.presenterEdit);
  // コメントの印: 種類ごとに テナントに従う / 付ける / 付けない
  for (const k of BADGE_KINDS) {
    const tenantOn = (state.d.tenantCommentBadges || {})[k] === true;
    $(`em-ev-badge-${k}`).replaceChildren(
      el('option', { text: `テナントに従う（いまは${badgeLabel(tenantOn)}）`, attrs: { value: '' } }),
      el('option', { text: badgeLabel(true), attrs: { value: 'on' } }),
      el('option', { text: badgeLabel(false), attrs: { value: 'off' } }),
    );
    $(`em-ev-badge-${k}`).value = videoValue((s.commentBadges || {})[k]);
  }
  // 投稿者の ID（視聴のコメント一覧に出すか。09 §7.14）: テナントに従う / 出す / 出さない
  const idLabel = (on) => (on ? '出す' : '出さない');
  $('em-ev-author-id').replaceChildren(
    el('option', { text: `テナントに従う（いまは${idLabel(state.d.tenantCommentAuthorId === true)}）`, attrs: { value: '' } }),
    el('option', { text: idLabel(true), attrs: { value: 'on' } }),
    el('option', { text: idLabel(false), attrs: { value: 'off' } }),
  );
  $('em-ev-author-id').value = videoValue(s.commentAuthorId);
  // 会場 QR: 使えるリンク（と、いま選んでいるリンク）
  const links = guestLinks.filter((l) => l.usable || l.id === event.qrGuestLinkId);
  $('em-qr').replaceChildren(el('option', { text: 'なし（大会ページの URL。ログインが要る）', attrs: { value: '' } }),
    ...links.map((l) => el('option', {
      text: `${l.label || '名前なし'}（期限 ${fmtDateTime(l.expiresAt)}${l.usable ? '' : '・使えません'}）`, attrs: { value: l.id },
    })));
  $('em-qr').value = event.qrGuestLinkId || '';
  // 書きかけの欄は、サーバの値で上書きしない（ほかの保存・ほかの画面の変更で読み直しても消えない）。書きかけがあれば帯を出したまま
  restoreDrafts($('em-info-form'));
  $('em-ev-notice').disabled = $('em-ev-notice-inherit').checked;
  // 読み込むまでは保存できない（空の欄で上書きしないように）
  infoBar.saveButton.disabled = false;
  if (infoDirty()) infoBar.show();
  else infoBar.hide();
}

/** 帯の「保存」: 大会の情報（変えたとき）と会場 QR（変えたとき。別の API）を保存する */
async function saveInfo() {
  const v = (id) => $(id).value;
  const inherit = $('em-ev-notice-inherit').checked;
  const qr = v('em-qr') || null;
  const qrChanged = qr !== (state.d.event.qrGuestLinkId || null);
  // 大会の情報は、書きかけがあるとき（と、何を変えたか分からないとき）に送る
  const sendInfo = hasDrafts('em-ev-') || !qrChanged;
  const okText = sendInfo && qrChanged ? '大会の情報と会場の参加 QR のリンクを保存しました。'
    : qrChanged ? '会場の参加 QR のリンクを保存しました。' : '大会の情報を保存しました。';
  // 既定の中継サーバを変える: 既定に従っているトラックの演目も一緒に移る（07 §4）。配信中の演目は配信が切れるので、先に確かめる
  const nextDefault = v('em-ev-server') || null;
  if (sendInfo && nextDefault !== (state.d.event.defaultMediaServerId || null)) {
    const next = servers().find((s) => (nextDefault ? s.id === nextDefault : s.isDefault));
    const follow = new Set(state.d.tracks.filter((t) => !t.defaultMediaServerId).map((t) => t.id));
    const onLive = next ? state.d.programs.filter((p) => follow.has(p.trackId) && p.live && p.mediaServerId !== next.id) : [];
    if (onLive.length && !confirm(cutConfirm(onLive))) return null;
  }
  return run(async () => {
    let r = true;
    if (sendInfo) {
      r = await api(M('/manage'), {
        method: 'PATCH',
        body: {
          title: v('em-ev-title').trim(), description: v('em-ev-desc'),
          startsAt: fromLocalInput(v('em-ev-starts')), endsAt: fromLocalInput(v('em-ev-ends')), timezone: v('em-ev-tz').trim() || 'Asia/Tokyo',
          settings: {
            posterNotice: inherit ? null : v('em-ev-notice'), ngWordMode: v('em-ev-ng') || null, streamQuality: v('em-ev-quality') || null,
            viewerVideo: videoInput(v('em-ev-video')),
            presenterEdit: videoInput(v('em-ev-presenter-edit')),
            commentBadges: Object.fromEntries(BADGE_KINDS.map((k) => [k, videoInput(v(`em-ev-badge-${k}`))])),
            commentAuthorId: videoInput(v('em-ev-author-id')),
          },
          defaultMediaServerId: v('em-ev-server') || null,
        },
      });
      clearDrafts(...INFO_DRAFTS); // 保存できた: 次の描画からサーバの値を出す
    }
    if (qrChanged) await api(M('/qr-link'), { method: 'PUT', body: { guestLinkId: qr } });
    clearDrafts('em-qr');
    return r;
  }, okText).then((r) => {
    // 演目も移った（既定に従っているトラックの演目。07 §4）
    if (r && r.moved) say(`${okText}\n${movedText(r)}`, (r.cut || []).length > 0);
    return r;
  });
}

/** 帯の「元に戻す」: 書きかけを捨てて、読み込んだ値に戻す */
function resetInfo() {
  clearDrafts(...INFO_DRAFTS, 'em-qr');
  renderInfo();
}

function renderServers() {
  const list = servers();
  $('em-servers').replaceChildren(list.length
    ? rowList(list.map((s) => rowItem({
      title: s.name,
      pills: [s.status !== 'active' ? statusPill('server', s.status) : null, s.isDefault ? pill('テナントの既定') : null],
      meta: [
        `同時配信の見込み ${s.planned}`,
        `目安 ${s.maxLivePrograms ? s.maxLivePrograms : '—'}`,
        s.over ? el('span', { class: 'warn-text', text: '目安を超えています（別のサーバへの振り分けを検討）' }) : null,
      ],
    })))
    : el('p', { class: 'warn-text', text: 'このテナントで使える中継サーバがありません。サーバ管理者に依頼してください。' }));
}

// ===== トラック =====
function renderTracks() {
  const tracks = state.d.tracks;
  $('em-tracks').replaceChildren(...tracks.map((t, i) => trackBlock(t, i, tracks)));
  restoreDrafts($('em-tracks')); // 演目を足す欄の書きかけ（開いた欄の中身は、作るときに戻す）
}

/** トラックの枠: 頭の行（名前・オンエア・設定・「…」）・演目の行・「＋ 演目を足す」 */
function trackBlock(t, i, tracks) {
  const progs = programsOf(t.id);
  const onAir = progs.find((p) => p.id === t.onAirProgramId);
  // 見出しには、実際に使われる中継サーバを出す（上位の既定に従っているときは「（既定）」。2026-12-02）
  const srv = trackServer(t);
  const move = (delta) => {
    const ids = tracks.map((x) => x.id);
    const [x] = ids.splice(i, 1);
    ids.splice(i + delta, 0, x);
    run(() => api(M('/tracks/order'), { method: 'PUT', body: { ids } }), 'トラックの並びを変えました。');
  };
  const key = `track:${t.id}`;
  const head = rowItem({
    title: el('h3', {}, [el('span', { text: t.name }), el('span', { class: 'muted', text: `（${t.slug}）` })]),
    pills: [onAir ? pill(`オンエア: ${onAir.title}`, 'visible') : pill('待機')],
    meta: [
      `演目 ${progs.length}`,
      `中継サーバ: ${srv ? `${srv.name}${t.defaultMediaServerId ? '' : '（既定）'}` : t.defaultMediaServerId ? '—' : 'なし'}`,
      `一般参加者への映像: ${t.viewerVideo ? '公開' : '会場だけ'}${typeof t.viewerVideoSetting === 'boolean' ? '' : '（大会に従う）'}`,
      // 演者映像（使うトラックだけ出す。14 §4）
      t.cameraPip || t.cameraCut ? `演者映像: ${[t.cameraPip ? '演者 PIP' : null, t.cameraCut ? 'カメラ割込み' : null].filter(Boolean).join('・')}` : null,
      // サーバ合成（合成サーバを中継サーバにしたトラックだけ出す。設定は無い＝自動。条件を満たしていなければ理由。16 §7.2）
      t.compose && t.compose.server
        ? (t.compose.blockers.length
          ? el('span', { class: 'warn-text', text: `サーバ合成: 条件を満たしていません — ${t.compose.blockers.join('／')}` })
          : 'サーバ合成: あり')
        : null,
    ],
    details: () => trackSettings(t),
    detailsLabel: '設定',
    open: state.open.has(key),
    onToggle: (open) => {
      if (open) state.open.add(key);
      else {
        state.open.delete(key);
        clearDrafts(`track:${t.id}:`); // 閉じたら書きかけは捨てる
      }
    },
    more: [
      i > 0 ? { label: '上へ移す', onClick: () => move(-1) } : null,
      i < tracks.length - 1 ? { label: '下へ移す', onClick: () => move(1) } : null,
      {
        label: '名前を変える',
        onClick: () => {
          const name = prompt('トラックの名前', t.name);
          if (name === null || !name.trim()) return;
          run(() => api(M(`/tracks/${t.id}`), { method: 'PATCH', body: { name: name.trim() } }), 'トラックの名前を変えました。');
        },
      },
      {
        label: '削除',
        danger: true,
        onClick: () => {
          if (!confirm(`トラック「${t.name}」を削除しますか？`)) return;
          run(() => api(M(`/tracks/${t.id}`), { method: 'DELETE' }), 'トラックを削除しました。');
        },
      },
    ],
  });
  return el('section', { class: 'tr-block', attrs: { 'data-track': t.slug } }, [
    el('div', { class: 'arows tr-head' }, [head]),
    rowList(progs.map((p, j) => programRow(p, j, progs, t)), '演目はまだありません。'),
    addProgramBox(t),
  ]);
}

/** トラックの設定（行を開いて出す）: 中継サーバ（演目も一緒に移る。07 §4）・一般参加者への映像の公開（トラックの上書き。07 §17） */
function trackSettings(t) {
  const srvSel = select([{ value: '', label: inheritLabel(inheritedServer()) }, ...serverOpts()], t.defaultMediaServerId || '', {
    'aria-label': `${t.name} の中継サーバ`, 'data-draft': `track:${t.id}:server`,
  });
  const videoSel = select([
    { value: '', label: `大会に従う（いまは${eventVideo() ? '公開' : '会場だけ'}）` },
    { value: 'on', label: videoLabel(true) },
    { value: 'off', label: videoLabel(false) },
  ], videoValue(t.viewerVideoSetting), { 'aria-label': `${t.name} の一般参加者への映像の公開`, 'data-draft': `track:${t.id}:video` });
  // 演者映像（演者を写すカメラ。14 §4）: 演者 PIP とカメラ割込みを、別々に使う・使わない。既定は使わない（今までどおり）
  const useOpts = [{ value: 'off', label: '使わない' }, { value: 'on', label: '使う' }];
  const camPipSel = select(useOpts, t.cameraPip ? 'on' : 'off', { 'aria-label': `${t.name} の演者 PIP`, 'data-draft': `track:${t.id}:campip` });
  const camCutSel = select(useOpts, t.cameraCut ? 'on' : 'off', { 'aria-label': `${t.name} のカメラ割込み`, 'data-draft': `track:${t.id}:camcut` });
  // 変えたものだけ送る（映像の公開を送ると、開いている画面へ知らせが飛ぶため）
  const save = () => {
    const body = {};
    if ((srvSel.value || null) !== (t.defaultMediaServerId || null)) body.defaultMediaServerId = srvSel.value || null;
    const video = videoInput(videoSel.value);
    if (video !== (typeof t.viewerVideoSetting === 'boolean' ? t.viewerVideoSetting : null)) body.viewerVideo = video;
    if ((camPipSel.value === 'on') !== !!t.cameraPip) body.cameraPip = camPipSel.value === 'on';
    if ((camCutSel.value === 'on') !== !!t.cameraCut) body.cameraCut = camCutSel.value === 'on';
    if (!Object.keys(body).length) { say('変更はありません。', false); return; }
    // 中継サーバを変える: 演目も一緒に移る（07 §4）。配信中の演目は配信が切れるので、先に確かめる
    if ('defaultMediaServerId' in body) {
      const target = body.defaultMediaServerId ? servers().find((s) => s.id === body.defaultMediaServerId) : inheritedServer();
      const onLive = target ? state.d.programs.filter((p) => p.trackId === t.id && p.live && p.mediaServerId !== target.id) : [];
      if (onLive.length && !confirm(cutConfirm(onLive))) return;
    }
    const okText = [
      'defaultMediaServerId' in body ? 'トラックの中継サーバを保存しました。' : null,
      'viewerVideo' in body ? `「${t.name}」の映像の公開を保存しました。` : null,
      'cameraPip' in body || 'cameraCut' in body ? `「${t.name}」の演者映像の設定を保存しました。` : null,
    ].filter(Boolean).join('\n');
    run(async () => {
      const r = await api(M(`/tracks/${t.id}`), { method: 'PATCH', body });
      clearDrafts(`track:${t.id}:`); // 保存できた: 次の描画からサーバの値を出す
      state.open.delete(`track:${t.id}`); // 保存したら閉じる
      return r;
    }, okText).then((r) => {
      // 演目も移った: 結果（移した数・配信が切れた演目・同時配信の目安の警告。07 §4・§16）を足して出す
      if (!r || !r.moved) return;
      const warns = (r.warnings || []).map((w) => `⚠ ${w.message}`);
      say([`${okText}\n${movedText(r)}`, ...warns].join('\n'), (r.cut || []).length > 0 || warns.length > 0);
    });
  };
  const wrap = el('div', {}, [
    el('div', { class: 'form-grid two' }, [
      field('中継サーバ', srvSel, 'このトラックの演目が載ります'),
      field('一般参加者への映像の公開', videoSel, t.viewerVideo ? 'いまは公開' : 'いまは会場だけ'),
      field('演者 PIP', camPipSel, '演者のカメラ映像を小さく重ねる'),
      field('カメラ割込み', camCutSel, '会場の映像を演者のカメラに入れ替える'),
    ]),
    el('div', { class: 'row' }, [btn('保存', save, 'btn small')]),
  ]);
  restoreDrafts(wrap);
  return wrap;
}

/** 「＋ 演目を足す」（トラックの枠の下。開いたままにすると読み直しても開いたまま。続けて足せる） */
function addProgramBox(t) {
  const title = input('', { maxlength: '100', placeholder: '演目の題名', 'aria-label': `${t.name} に足す演目の題名`, class: 'grow', 'data-draft': `prog:new:${t.id}:title` });
  const speaker = input('', { maxlength: '64', placeholder: '発表者の表示名（任意）', 'aria-label': `${t.name} に足す演目の発表者の表示名`, 'data-draft': `prog:new:${t.id}:speaker` });
  const add = btn('足す', async () => {
    const name = title.value.trim();
    if (!name) { say('演目の題名を入れてください。'); return; }
    const r = await run(async () => {
      const res = await api(M('/programs'), { method: 'POST', body: { trackId: t.id, title: name, speakerLabel: speaker.value.trim() } });
      clearDrafts(`prog:new:${t.id}:`); // 足せた: 欄を空に戻す
      return res;
    });
    sayResult(r, `演目「${name}」を足しました。`);
  }, 'btn small');
  for (const n of [title, speaker]) n.addEventListener('keydown', (e) => { if (isEnterKey(e)) add.click(); });
  return createBox('演目を足す', [el('div', { class: 'row' }, [title, speaker, add])], {
    open: state.addOpen.has(t.id),
    onToggle: (open) => (open ? state.addOpen.add(t.id) : state.addOpen.delete(t.id)),
  });
}

// ===== 演目 =====
function sourceLabel(p) {
  if (p.sourceKind !== 'device') return '画面共有';
  const d = inputsBound().find((x) => x.id === p.sourceDeviceId);
  return d ? d.name : 'NanoKVM';
}

// 発表ページ（…/p/{演目}/present）。開けるのは、その演目の発表者と運営（大会管理者・テナント管理者・運営スタッフ）。
// v1 の発表者 URL と違って配信キーは入っていない（渡された人も、ログインして発表者に指名されていないと開けない）
const presentPath = (p) => ctx.programPage(p.id, 'present');

/** 発表ページを新しいタブで開く（大会の管理の画面は残す） */
function openPresent(p) {
  window.open(presentPath(p), '_blank', 'noopener');
}

/** 発表ページの URL を写す（写せないブラウザ・http では、選んで写せるように出す） */
async function copyPresentUrl(p) {
  const url = new URL(presentPath(p), location.href).href;
  if (await copyText(url)) say(`「${p.title}」の発表ページの URL をコピーしました（発表者と運営だけが開けます）。`, false);
  else prompt(`「${p.title}」の発表ページの URL です。コピーしてください（発表者と運営だけが開けます）。`, url);
}

/** 演目の行: ▲▼（並び）・題名と状態・補足、「編集」「発表者」で欄を開く（開くのは 1 つ）。削除は「…」 */
function programRow(p, j, progs, t) {
  const srv = servers().find((s) => s.id === p.mediaServerId);
  const reorder = async (delta) => {
    const ids = progs.map((x) => x.id);
    const [x] = ids.splice(j, 1);
    ids.splice(j + delta, 0, x);
    const r = await ask(state.socket, 'programs:reorder', { trackId: t.id, orderIds: ids });
    if (r.error) { say(r.error.message || errorMessage(r.error.code)); return; }
    await load();
  };
  let lead = null;
  if (state.d.event.status !== 'archived') {
    const up = btn('▲', () => reorder(-1), 'btn ghost small', { 'aria-label': `${p.title} を上へ` });
    const down = btn('▼', () => reorder(1), 'btn ghost small', { 'aria-label': `${p.title} を下へ` });
    up.disabled = j === 0;
    down.disabled = j === progs.length - 1;
    lead = el('div', { class: 'arow-order' }, [up, down]);
  }
  let row = null;
  const close = () => { if (row) row._close(); };
  const onAir = p.id === t.onAirProgramId;
  // 補足は、既定と違うものだけ（毎行に同じ言葉が並ぶと、違いが埋もれる。2026-12-02）:
  //   中継サーバはトラックの見出しと違うとき、入力は NanoKVM のとき、発表者・コメントはあるとき
  const base = trackServer(t);
  row = rowItem({
    lead,
    title: p.title,
    // 札は受付終了・配信中・オンエア中だけ（受付中まで並べると見分けにくい。09 §3.3）
    pills: [p.status !== 'open' ? statusPill('program', p.status) : null, p.live ? pill('配信中', 'visible') : null, onAir ? pill('オンエア中', 'visible') : null],
    meta: [
      p.speakerLabel || null,
      !base || p.mediaServerId !== base.id ? `中継: ${srv ? srv.name : '—'}` : null,
      p.sourceKind === 'device' ? `入力: ${sourceLabel(p)}` : null,
      p.presenters.length ? `発表者: ${p.presenters.map((x) => x.nickname).join('、')}` : null,
      p.commentCount ? `コメント ${p.commentCount}` : null, // 表示中のコメントの数（v1 の部屋の一覧と同じ。非表示は数えない）
      srv && srv.over ? el('span', { class: 'warn-text', text: '目安超え' }) : null,
    ],
    panels: [
      { key: 'e', label: '編集', build: () => programForm(p, close) },
      { key: 'p', label: '発表者', build: () => presenterForm(p) },
    ],
    // 読み直しの前に開いていた欄は開き直す
    open: state.open.has(`${p.id}:e`) ? 'e' : state.open.has(`${p.id}:p`) ? 'p' : null,
    onToggle: (open, key) => {
      if (open) state.open.add(`${p.id}:${key}`);
      else {
        state.open.delete(`${p.id}:${key}`);
        if (key === 'e') clearDrafts(`prog:${p.id}:`); // 閉じたら書きかけは捨てる
      }
    },
    more: [
      { label: '発表ページを開く', onClick: () => openPresent(p) },
      { label: '発表ページの URL をコピー', onClick: () => copyPresentUrl(p) },
      {
        label: '削除',
        danger: true,
        onClick: () => {
          if (!confirm(`演目「${p.title}」を削除しますか？ コメントも消えます。`)) return;
          run(() => api(M(`/programs/${p.id}`), { method: 'DELETE' }), `演目「${p.title}」を削除しました。`);
        },
      },
    ],
    attrs: { 'data-program': p.id },
  });
  if (onAir) row.classList.add('onair');
  return row;
}

/** 演目の編集の欄（close は欄を閉じる。閉じると書きかけを捨てる） */
function programForm(p, close) {
  const f = {
    title: input(p.title, { maxlength: '100' }),
    speakerLabel: input(p.speakerLabel || '', { maxlength: '64' }),
    description: textarea(p.description || '', { rows: '3', maxlength: '1000' }),
    status: select([{ value: 'open', label: '受付中' }, { value: 'closed', label: '受付終了（閲覧だけ）' }], p.status),
    scheduledAt: input(toLocalInput(p.scheduledAt), { type: 'datetime-local' }),
    durationMin: input(p.durationMin ?? '', { type: 'number', min: '1', max: '600' }),
    trackId: select(state.d.tracks.map((t) => ({ value: t.id, label: t.name })), p.trackId),
    source: select([
      { value: 'screen', label: '画面共有（発表者の PC）' },
      // 演者映像に選ばれている NanoKVM は出さない（用途を分ける。14 §5.2）
      ...inputsBound().filter((d) => d.kind === 'nanokvm' && !d.cameraTrackId).map((d) => ({ value: `device:${d.id}`, label: `${d.name}（NanoKVM）${d.status !== 'active' ? '・停止中' : ''}` })),
    ], p.sourceKind === 'device' ? `device:${p.sourceDeviceId}` : 'screen'),
    // 発表者による題名・説明の編集の上書き（04 §4.6）
    presenterEdit: select([
      { value: '', label: `大会に従う（いまは${editLabel(eventPresenterEdit())}）` },
      { value: 'on', label: editLabel(true) },
      { value: 'off', label: editLabel(false) },
    ], videoValue(p.presenterEditSetting)),
  };
  const archived = state.d.event.status === 'archived';
  if (archived) f.source.disabled = true; // 入力ソースは進行の操作（終了した大会では変えられない）
  // 書きかけを保つ（ほかの保存・ほかの画面の変更で読み直しても、開き直して戻す）
  for (const [k, n] of Object.entries(f)) n.dataset.draft = `prog:${p.id}:${k}`;
  const wrap = el('div', {}, [
    el('div', { class: 'form-grid' }, [
      field('題名', f.title), field('発表者の表示名', f.speakerLabel), field('コメントの受付', f.status),
      field('予定の時刻', f.scheduledAt), field('持ち時間（分）', f.durationMin), field('トラック', f.trackId, p.id === (state.d.tracks.find((t) => t.id === p.trackId) || {}).onAirProgramId ? 'オンエア中は移せません' : undefined),
      field('入力ソース', f.source, archived ? '終了した大会では変えられません' : 'NanoKVM は、この大会に括り付けた機器から選べます'),
      field('発表者による題名・説明の編集', f.presenterEdit, '「できる」なら、発表者が発表ページから変えられます'),
    ]),
    field('説明', f.description),
    el('div', { class: 'row' }, [
      btn('保存', async () => {
        const body = {
          title: f.title.value.trim(), speakerLabel: f.speakerLabel.value.trim(), description: f.description.value, status: f.status.value,
          scheduledAt: fromLocalInput(f.scheduledAt.value), durationMin: f.durationMin.value === '' ? null : Number(f.durationMin.value),
        };
        if (f.trackId.value !== p.trackId) {
          // 別の中継サーバのトラックへ移すと、中継サーバも替わる（07 §4）。配信中なら配信が切れるので、先に確かめる
          const to = trackServer(state.d.tracks.find((t) => t.id === f.trackId.value) || {});
          if (p.live && to && to.id !== p.mediaServerId && !confirm(cutConfirm([p]))) return;
          body.trackId = f.trackId.value;
        }
        const pe = videoInput(f.presenterEdit.value);
        if (pe !== (typeof p.presenterEditSetting === 'boolean' ? p.presenterEditSetting : null)) body.presenterEdit = pe;
        const r = await call(() => api(M(`/programs/${p.id}`), { method: 'PATCH', body }));
        if (!r) return;
        const cur = p.sourceKind === 'device' ? `device:${p.sourceDeviceId}` : 'screen';
        if (f.source.value !== cur) {
          const [kind, deviceId] = f.source.value.split(':');
          const res = await ask(state.socket, 'program:set-source', { programId: p.id, kind, ...(deviceId ? { deviceId } : {}) });
          if (res.error) {
            close();
            await load().catch(() => {});
            say(`演目は保存しましたが、入力ソースを変えられませんでした: ${res.error.message || errorMessage(res.error.code)}`);
            return;
          }
        }
        close();
        await load().catch((e) => say(failText(e)));
        sayResult(r, `演目「${body.title}」を保存しました。`);
      }, 'btn small'),
      btn('やめる', close),
    ]),
  ]);
  restoreDrafts(wrap);
  return wrap;
}

/** 発表者の欄: 指名した人（× で外す）と、メンバーを探して指名 */
function presenterForm(p) {
  // メンバーの一覧から選ぶ（重ねて出すダイアログ。打つとその場で絞り込む。2026-12-02 利用者の指示。09 §7.10）。
  // メールは伏せて届くので、メールアドレスで探すとき（@ を含む語）は、サーバで完全一致を照合する
  const pick = btn('＋ 発表者を選ぶ', () => pickPerson({
    title: `発表者を選ぶ — ${p.title}`,
    placeholder: '名前の一部か、メールアドレス全体',
    emptyText: 'このテナントに有効なメンバーがいません。',
    load: async (text) => {
      const r = await api(M(`/member-search?q=${enc(text)}`));
      return { items: r.members.map((m) => ({ id: m.userId, nickname: m.nickname, email: m.email })), more: !!r.more };
    },
    remote: (text) => text.includes('@'),
    isTaken: (m) => p.presenters.some((x) => x.userId === m.id),
    onPick: (m) => run(
      () => api(M(`/programs/${p.id}/presenters`), { method: 'POST', body: { userId: m.id } }),
      `${m.nickname} を「${p.title}」の発表者にしました。`,
    ),
    opener: () => document.querySelector(`[data-program="${p.id}"] [data-pick]`),
  }), 'btn ghost small', { 'data-pick': '', 'aria-haspopup': 'dialog' });
  return el('div', {}, [
    el('div', { class: 'tags' }, p.presenters.length ? p.presenters.map((x) => tag(x.nickname, () => {
      if (!confirm(`${x.nickname} を「${p.title}」の発表者から外しますか？`)) return;
      run(() => api(M(`/programs/${p.id}/presenters/${x.userId}`), { method: 'DELETE' }), '発表者から外しました。');
    }, `${x.nickname} を発表者から外す`)) : [el('span', { class: 'muted', text: '発表者はまだいません。' })]),
    el('div', { class: 'row' }, [pick]),
  ]);
}

// ===== デバイス =====
function renderDevices() {
  const outs = outputs();
  $('em-outputs').replaceChildren(listTitle(`この大会に割り当てられた出力デバイス（${outs.length}）`), rowList(outs.map(outputRow), 'ありません。'));
  const ins = inputsBound();
  $('em-inputs').replaceChildren(listTitle(`この大会に括り付けた入力デバイス（${ins.length}）`), rowList(ins.map((d) => rowItem({
    title: d.name,
    pills: [d.status !== 'active' ? statusPill('device', d.status) : null, d.kind === 'nanokvm' ? (d.live ? pill('配信中', 'visible') : pill('配信なし')) : null],
    meta: [KIND_LABELS[d.kind] || d.kind, d.cameraTrackName ? `演者映像: ${d.cameraTrackName}` : null],
  })), 'ありません。'));
  if (lcd) lcd.sync(outs); // 発表者モニターがある間だけ、状態の文言を取り直す
}

/** 出力デバイスの行: いまの割当先。「割当先を変える」で欄を開く */
function outputRow(d) {
  const a = d.assignment;
  const key = `out:${d.id}`;
  const mode = d.kind === 'kiosk' ? `・${(DISPLAY_MODES.find((m) => m.value === a.displayMode) || {}).label || a.displayMode}` : '';
  return rowItem({
    title: d.name,
    pills: [d.status !== 'active' ? statusPill('device', d.status) : null],
    meta: [
      KIND_LABELS[d.kind] || d.kind,
      d.kind === 'lcd' ? iotNumberText(d.iotNumber) : null, // 発表者モニターの宛先（v1 と同じ「#16」）
      el('span', { attrs: { 'data-assignment': '' }, text: `いま: トラック「${a.trackName}」・${a.mode === 'fixed_program' ? `演目「${a.programTitle}」に固定` : 'オンエアに追従'}${mode}` }),
      // 送信の状態（5 秒ごとに文言だけ取り直す。data-lcd-status）
      d.kind === 'lcd' ? lcdStatusNode(d.lcd, d.id) : null,
    ],
    details: () => outputForm(d),
    detailsLabel: '割当先を変える',
    open: state.open.has(key),
    onToggle: (open) => (open ? state.open.add(key) : state.open.delete(key)),
    attrs: { 'data-device': d.code },
  });
}

function outputForm(d) {
  const a = d.assignment;
  const trSel = select(state.d.tracks.map((t) => ({ value: t.id, label: t.name })), a.trackId, { 'aria-label': `${d.name} のトラック` });
  const prSel = el('select', { attrs: { 'aria-label': `${d.name} の演目の固定` } });
  const fill = () => {
    const list = programsOf(trSel.value);
    prSel.replaceChildren(el('option', { text: 'オンエアに追従', attrs: { value: '' } }),
      ...list.map((p) => el('option', { text: `演目「${p.title}」に固定`, attrs: { value: p.id } })));
    prSel.value = a.programId && list.some((p) => p.id === a.programId) ? a.programId : '';
  };
  fill();
  trSel.addEventListener('change', fill);
  const modeSel = d.kind === 'kiosk' ? select(DISPLAY_MODES, a.displayMode, { 'aria-label': `${d.name} の表示モード` }) : null;
  return [
    el('div', { class: 'form-grid two' }, [field('トラック', trSel), field('演目', prSel), modeSel ? field('表示モード', modeSel) : null].filter(Boolean)),
    el('div', { class: 'row' }, [btn('保存', () => run(async () => {
      const r = await api(M(`/outputs/${d.id}`), {
        method: 'PATCH', body: { trackId: trSel.value, programId: prSel.value || null, ...(modeSel ? { displayMode: modeSel.value } : {}) },
      });
      state.open.delete(`out:${d.id}`); // 保存したら閉じる（いまの割当先は行に出る）
      return r;
    }, `${d.name} の割当先を変えました。`), 'btn small')]),
  ];
}

// ===== NG 語 =====
function renderNg() {
  $('em-ng').replaceChildren(...(state.ngWords.length
    ? [el('div', { class: 'tags' }, state.ngWords.map((w) => tag(w.word, () => run(() => api(M(`/ng-words/${w.id}`), { method: 'DELETE' }), 'NG 語を消しました。'), `NG 語「${w.word}」を消す`)))]
    : [el('p', { class: 'muted', text: 'この大会の NG 語はまだありません。' })]));
}

async function addNg() {
  const word = $('em-ng-word').value.trim();
  if (!word) return;
  const r = await run(() => api(M('/ng-words'), { method: 'POST', body: { word } }), `NG 語「${word}」を追加しました。`);
  if (r) $('em-ng-word').value = '';
}

async function addTrack() {
  const name = $('em-tr-name').value.trim();
  if (!name) { say('トラックの名前を入れてください。'); return; }
  const r = await run(() => api(M('/tracks'), { method: 'POST', body: { name } }), `トラック「${name}」を足しました。`);
  if (r) {
    $('em-tr-name').value = '';
    $('em-tr-new').open = false;
  }
}

// ===== ほかの画面の変更 =====
function editing() {
  const a = document.activeElement;
  return state.open.size > 0 || (!!a && ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName));
}

function requestRefresh() {
  clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    if (editing()) { $('em-stale').classList.remove('hidden'); return; }
    load().catch((e) => say(failText(e)));
  }, 300);
}

async function main() {
  applyTheme();
  if (!ctx) { say('見つかりません。'); return; }
  tabs($('em-tabs'), [
    { id: 'info', label: '大会の情報', node: $('tab-info') },
    { id: 'programs', label: 'トラックと演目', node: $('tab-programs') },
    { id: 'devices', label: 'デバイス', node: $('tab-devices') },
    { id: 'ng', label: 'NG 語', node: $('tab-ng') },
  ]);
  for (const box of document.querySelectorAll('details.create-box')) wireCreateBox(box);
  infoBar = saveBar($('em-info-form'), { onSave: saveInfo, onReset: resetInfo, saveId: 'em-ev-save', disabled: true });
  $('em-info-form').appendChild(infoBar.node);
  $('em-ev-notice-inherit').addEventListener('change', () => { $('em-ev-notice').disabled = $('em-ev-notice-inherit').checked; });
  $('em-tr-add').addEventListener('click', addTrack);
  $('em-tr-name').addEventListener('keydown', (e) => { if (isEnterKey(e)) $('em-tr-add').click(); });
  $('em-ng-add').addEventListener('click', addNg);
  $('em-ng-word').addEventListener('keydown', (e) => { if (isEnterKey(e)) addNg(); });
  // 「読み直す」: 書きかけを捨てて、サーバの値で描き直す
  $('em-reload').addEventListener('click', () => { state.open.clear(); clearDrafts('prog:', 'em-', 'track:'); load().catch((e) => say(failText(e))); });
  lcd = lcdPoller(() => api(M('/devices')));
  state.socket = connectSocket();
  state.socket.on('connect', () => { if (state.d) ask(state.socket, 'event:join', { eventId: state.d.event.id }); });
  for (const ev of ['event:changed', 'program:update', 'program:removed', 'programs:order', 'track:on-air']) state.socket.on(ev, requestRefresh);
  state.socket.on('event:removed', () => say('この大会は削除されました。'));
  try {
    await load();
    if (state.socket.connected) await ask(state.socket, 'event:join', { eventId: state.d.event.id });
  } catch (e) {
    say(failText(e));
  }
}

main();
