'use strict';

// 監査ログの網羅: 権限の表（doc/v2/04_roles_permissions.md §4）で「記録」とした操作が、コードのどこかで監査ログの action として
// 書かれていること（消してしまったときに気付くための見張り。実際に記録されることは各機能の試験で確かめている）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', '..', 'src');
const DEPLOY = path.join(__dirname, '..', '..', 'deploy');

function readAll(dir, exts) {
  let out = '';
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out += readAll(p, exts);
    else if (exts.some((e) => ent.name.endsWith(e))) out += `${fs.readFileSync(p, 'utf8')}\n`;
  }
  return out;
}

// 04 §4 の「記録」の行 → action（第 1 段階の分）
const REQUIRED = {
  'サーバの設定': ['server.settings'],
  'テナントの作成・停止・再開': ['tenant.create', 'tenant.suspend', 'tenant.resume'],
  'テナントの削除（CLI）': ['tenant.delete'],
  'テナント管理者・大会管理者の指名・解除': ['role.grant', 'role.revoke'],
  '中継サーバの台帳・テナントへの割当': ['media_server.add', 'media_server.update', 'media_server.delete', 'media_server.assign', 'media_server.allow', 'media_server.preview_key'],
  'IoT 番号のテナントへの割当': ['iot_number.assign'],
  'アカウントの停止・再開': ['user.disable', 'user.enable'],
  // recovery.reject: 使うときに条件が外れていて断った（2026-12-01 の点検で足した確かめ直し）
  '回復リンクの発行・使用': ['recovery.issue', 'recovery.use', 'recovery.reject'],
  'サーバ管理者の昇格・解除（CLI）': ['user.promote', 'user.demote'],
  '参加申請の除名・自動の却下・脱退': ['member.remove', 'member.auto_reject', 'member.leave'],
  '招待リンク': ['invite.create', 'invite.revoke'],
  'ゲスト参加リンク': ['guest_link.create', 'guest_link.update', 'guest_link.revoke'],
  'デバイス': ['device.create', 'device.update', 'device.delete', 'device.key', 'device.bind', 'device.unbind', 'device.assign', 'device.unassign', 'device.output'],
  '大会の作成・公開・終了・削除・情報': ['event.create', 'event.status', 'event.delete', 'event.update'],
  'テナント設定・NG 語': ['tenant.settings', 'ng_word.add', 'ng_word.remove'],
  'トラック・演目（削除と変更）': ['track.delete', 'program.delete', 'program.update'],
  '発表者の指名・解除': ['presenter.add', 'presenter.remove'],
  'モデレーション（非表示・削除）': ['comment.hide', 'comment.unhide', 'comment.delete'],
  'アカウント設定・パスキー・退会': ['user.update', 'passkey.add', 'passkey.delete', 'user.delete'],
  '掃除・バックアップ・v1 からの移行（運用）': ['system.purge', 'system.backup', 'system.migrate_legacy'],
};

test('権限の表で「記録」とした操作の action が、コード（src・deploy）に書かれている', () => {
  const code = readAll(SRC, ['.js']) + readAll(DEPLOY, ['.sh']);
  const missing = [];
  for (const [what, actions] of Object.entries(REQUIRED)) {
    for (const a of actions) if (!code.includes(`'${a}'`)) missing.push(`${what}: ${a}`);
  }
  assert.deepEqual(missing, []);
  // 参加申請の承認・却下・参加禁止・解除は action を組み立てる（member.<動作>）。動作の一覧と組み立てがあること
  assert.ok(code.includes('`member.${action}`'));
  assert.ok(code.includes("['approve', 'reject', 'ban', 'unban']"));
});
