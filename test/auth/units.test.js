'use strict';

// 認証まわりの単体（DB なし）: 暗号・入力の検査・レート制限・Cookie・表示の補助。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { randomToken, sha256, isTokenShape, parseMasterKey, createCipher } = require('../../src/services/crypto');
const v = require('../../src/auth/validate');
const { createRateLimiter, ipKey } = require('../../src/auth/rateLimit');
const { parseCookies, setCookie, clearCookie, NAMES } = require('../../src/auth/cookies');
const { describeUserAgent, maskIp } = require('../../src/auth/sessions');
const { redactPath } = require('../../src/http/errors');
const { createCsrfGuard } = require('../../src/auth/csrf');

test('トークンは 32 バイトの base64url（43 文字）・ハッシュは 32 バイト', () => {
  const t = randomToken();
  assert.equal(t.length, 43);
  assert.ok(isTokenShape(t));
  assert.ok(!isTokenShape(`${t}x`));
  assert.ok(!isTokenShape('a'.repeat(42) + '='));
  assert.ok(!isTokenShape(undefined));
  assert.equal(sha256(t).length, 32);
  assert.notEqual(randomToken(), t);
});

test('マスターキー: base64・base64url・hex を受け、32 バイト以外は断る', () => {
  const raw = crypto.randomBytes(32);
  assert.deepEqual(parseMasterKey(raw.toString('base64')), raw);
  assert.deepEqual(parseMasterKey(raw.toString('base64url')), raw);
  assert.deepEqual(parseMasterKey(raw.toString('hex')), raw);
  assert.throws(() => parseMasterKey(crypto.randomBytes(16).toString('base64')));
  assert.throws(() => parseMasterKey(''));
  assert.throws(() => parseMasterKey('changeme'));
});

test('暗号化: 戻せる・改ざん/用途違い/鍵違いは失敗・同じ平文でも毎回違う暗号文', () => {
  const c = createCipher(crypto.randomBytes(32));
  const blob = c.encrypt('秘密のトークン', 'invite');
  assert.equal(c.decryptString(blob, 'invite'), '秘密のトークン');
  assert.notDeepEqual(c.encrypt('秘密のトークン', 'invite'), blob);
  assert.throws(() => c.decrypt(blob, 'guest_link'));
  const tampered = Buffer.from(blob);
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => c.decrypt(tampered, 'invite'));
  assert.throws(() => createCipher(crypto.randomBytes(32)).decrypt(blob, 'invite'));
  assert.throws(() => c.decrypt(Buffer.from('short'), 'invite'));
  // HMAC は用途で変わる
  assert.notDeepEqual(c.hmac('a', 'x'), c.hmac('b', 'x'));
  assert.deepEqual(c.hmac('a', 'x'), c.hmac('a', 'x'));
});

test('メールアドレス: 小文字にそろえ、形式と文字数だけ見る', () => {
  assert.equal(v.normalizeEmail('  Taro.Yamada@Example.COM '), 'taro.yamada@example.com');
  assert.equal(v.normalizeEmail('a@b'), null); // ドメインに . が無い
  assert.equal(v.normalizeEmail('a b@example.com'), null);
  assert.equal(v.normalizeEmail('@example.com'), null);
  assert.equal(v.normalizeEmail(`${'a'.repeat(250)}@example.com`), null);
  assert.equal(v.normalizeEmail(42), null);
  assert.equal(v.normalizeEmail('a\u0000@example.com'), null);
});

test('ニックネーム: 1〜32 文字（コードポイント）・制御文字と向きの制御文字は不可', () => {
  assert.equal(v.normalizeNickname('  たろう '), 'たろう');
  assert.equal(v.normalizeNickname('😀'.repeat(32)), '😀'.repeat(32)); // UTF-16 では 64 単位
  assert.equal(v.normalizeNickname('😀'.repeat(33)), null);
  assert.equal(v.normalizeNickname('   '), null);
  assert.equal(v.normalizeNickname('a\nb'), null);
  assert.equal(v.normalizeNickname('abc\u202Egpj.exe'), null);
  assert.equal(v.normalizeNickname('👨\u200D👩\u200D👧'), '👨\u200D👩\u200D👧'); // 結合子（ZWJ）は使える
  assert.equal(v.normalizeLabel(undefined), '');
  assert.equal(v.normalizeLabel('x'.repeat(65)), null);
});

test('戻り先: 同じオリジンのパスだけ', () => {
  assert.equal(v.sanitizeReturnTo('/t/demo/abc?x=1#y'), '/t/demo/abc?x=1#y');
  for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example/', 'javascript:alert(1)', 't/demo',
    '', '/login', '/recover/x', `/${'a'.repeat(600)}`, '/a\nb']) {
    assert.equal(v.sanitizeReturnTo(bad), null, bad);
  }
  assert.equal(v.sanitizeReturnTo('/portal'), '/portal');
  // 招待の「ログインして参加」は、ログインの後に招待画面へ戻る（[03] §3.3）
  assert.equal(v.sanitizeReturnTo('/invite/abc'), '/invite/abc');
  // ゲスト参加の画面の「ログイン」も、ログインの後にその画面へ戻る（[03] §7.1。2026-12-04）
  assert.equal(v.sanitizeReturnTo('/g/abc'), '/g/abc');
  assert.equal(v.sanitizeReturnTo('/x/../g/abc'), '/g/abc');
});

test('戻り先: 「..」「.」をたどった後に「//」で始まるもの（外のサイトになる）は捨てる', () => {
  // 2026-12-01 の点検: 生の値は「/」で始まるが、正規化すると「//evil.example」になって外へ移っていた
  for (const bad of ['/..//evil.example', '/.//evil.example', '/a/..//evil.example', '/%2e%2e//evil.example',
    '/%2E%2E//evil.example?x#y', '/.%2e//evil.example', '/a/b/../..//evil.example', '/login/..//evil.example']) {
    assert.equal(v.sanitizeReturnTo(bad), null, bad);
  }
  // ログイン・回復の画面は、たどった後の形で見分ける（大文字でも同じ画面が開くので捨てる）
  for (const bad of ['/a/../login', '/./login?x=1', '/%2e%2e/recover/abc', '/Login', '/RECOVER/abc']) {
    assert.equal(v.sanitizeReturnTo(bad), null, bad);
  }
  // たどった後も同じオリジンのパスなら、たどった後の形で返す（途中の「//」・検索の「//」は外へ出ない）
  assert.equal(v.sanitizeReturnTo('/t/demo/x/../abc?u=//y#//z'), '/t/demo/abc?u=//y#//z');
  assert.equal(v.sanitizeReturnTo('/t/demo//abc'), '/t/demo//abc');
  assert.equal(v.sanitizeReturnTo('/../portal'), '/portal');
  // 返した値は、もう一度通しても変わらない（途中状態に入れた値を、使うときに確かめ直せる）
  for (const ok of ['/t/demo/abc?x=1#y', '/t/demo//abc', '/portal', '/a%20b']) {
    assert.equal(v.sanitizeReturnTo(v.sanitizeReturnTo(ok)), v.sanitizeReturnTo(ok), ok);
  }
});

test('IP と User-Agent の後片付け', () => {
  assert.equal(v.cleanIp('::ffff:192.168.1.2'), '192.168.1.2');
  assert.equal(v.cleanIp('2001:db8::1'), '2001:db8::1');
  assert.equal(v.cleanIp('not-an-ip'), null);
  assert.equal(v.cleanUserAgent('x'.repeat(300)).length, 256);
  assert.equal(maskIp('203.0.113.45'), '203.0.113.x');
  assert.equal(maskIp('2001:db8:1:2::5'), '2001:db8:1:…');
  assert.equal(describeUserAgent('Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36'), 'Chrome（Android）');
  assert.equal(describeUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0'), 'Edge（Windows）');
  assert.equal(describeUserAgent(''), '不明なブラウザ');
});

test('レート制限: 上限を越えたら 429 相当・時間窓が明けたら戻る・IP ごと', () => {
  let now = 1_000_000;
  const rl = createRateLimiter({ rules: { x: { limit: 3, windowMs: 60_000 } }, now: () => now });
  for (let i = 0; i < 3; i += 1) assert.ok(rl.hit('x', '10.0.0.1').ok);
  const over = rl.hit('x', '10.0.0.1');
  assert.equal(over.ok, false);
  assert.equal(over.retryAfterSec, 60);
  assert.ok(rl.hit('x', '10.0.0.2').ok); // 別の IP は数えない
  now += 60_000;
  assert.ok(rl.hit('x', '10.0.0.1').ok);
  assert.throws(() => rl.hit('nope', 'a'));
});

test('IPv6 は /64 ごとに数える', () => {
  assert.equal(ipKey('2001:db8:1:2:aaaa::1'), ipKey('2001:db8:1:2:bbbb::2'));
  assert.notEqual(ipKey('2001:db8:1:2::1'), ipKey('2001:db8:1:3::1'));
  assert.equal(ipKey('::ffff:10.1.2.3'), '10.1.2.3');
});

test('Cookie: __Host- 接頭辞・Secure・HttpOnly・SameSite=Lax・Path=/・Domain なし', () => {
  const headers = [];
  const res = { append: (k, val) => headers.push([k, val]) };
  setCookie(res, NAMES.session, 'abc', 100.7);
  clearCookie(res, NAMES.guest);
  assert.deepEqual(headers[0], ['Set-Cookie', '__Host-ltcs_sid=abc; Path=/; Max-Age=100; Secure; HttpOnly; SameSite=Lax']);
  assert.match(headers[1][1], /^__Host-ltcs_gid=; Path=\/; Max-Age=0;/);
  assert.ok(!/domain/i.test(headers[0][1]));
  const c = parseCookies('a=1; __Host-ltcs_sid=tok; a=2; bad; =x');
  assert.equal(c.a, '1');
  assert.equal(c['__Host-ltcs_sid'], 'tok');
});

test('CSRF: 自オリジンの判定（Origin、無ければ Sec-Fetch-Site）', () => {
  const { isSameOrigin } = createCsrfGuard({ publicOrigin: 'https://lt.example.test/' });
  assert.ok(isSameOrigin({ origin: 'https://lt.example.test' }));
  assert.ok(isSameOrigin({ origin: 'HTTPS://LT.EXAMPLE.TEST' }));
  assert.ok(!isSameOrigin({ origin: 'https://lt.example.test.evil' }));
  assert.ok(!isSameOrigin({ origin: 'null' }));
  assert.ok(isSameOrigin({ 'sec-fetch-site': 'same-origin' }));
  assert.ok(!isSameOrigin({ 'sec-fetch-site': 'same-site' }));
  assert.ok(!isSameOrigin({}));
  assert.throws(() => createCsrfGuard({ publicOrigin: '' }));
});

test('ログに出すパスからリンクのトークンを伏せる', () => {
  const t = randomToken();
  assert.equal(redactPath(`/api/invites/${t}/accept?x=1`), '/api/invites/…/accept');
});
