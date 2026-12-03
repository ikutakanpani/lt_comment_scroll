'use strict';

// IoT サーバ（「画面の配信」）の受け口への要求（発表者モニターの描画プロセス用）。
//   GET {url}/api/screens/{番号}/status   画面の大きさと、機器がつながっているか
//   PUT {url}/api/screens/{番号}          本文に PNG。そのデバイスの「映したい画面」を置き換える
// どちらも Authorization: Bearer <トークン>。応答は状態の JSON（成功）か {"error":"…"}（失敗）。
// 仕様は doc/02_design/presenter_lcd_spec.md の 5 章（相手側は IoT サーバの仕様書 15.5）。

/**
 * @param {{url:string, token:string, timeoutMs:number}} opts
 * 戻り値の各関数は、例外を投げずに次のどちらかを返す:
 *   { ok:true,  status:200, info:{ width, height, online } }
 *   { ok:false, status:<HTTP の状態コード。届かなければ 0>, code:<IoT サーバの error。無ければ network / http_<n> / bad_response> }
 */
function create({ url, token, timeoutMs }) {
  const auth = { Authorization: `Bearer ${token}` };

  async function call(method, path, body, signal) {
    let res;
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      res = await fetch(url + path, {
        method,
        headers: body ? { ...auth, 'Content-Type': 'image/png' } : auth,
        body,
        // 転送（たとえば認証画面への 302）には従わない。トークンを別の宛先へ送らない
        redirect: 'manual',
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
    } catch (e) {
      return { ok: false, status: 0, code: 'network' };
    }
    let json = null;
    try { json = await res.json(); } catch (e) { /* JSON でない応答（途中の機器のエラーページなど） */ }
    if (res.status === 200) {
      if (json && Number.isInteger(json.width) && Number.isInteger(json.height) && json.width > 0 && json.height > 0) {
        return { ok: true, status: 200, info: { width: json.width, height: json.height, online: json.online === true } };
      }
      return { ok: false, status: 200, code: 'bad_response' };
    }
    const code = json && typeof json.error === 'string' && /^[a-z_]{1,40}$/.test(json.error) ? json.error : `http_${res.status}`;
    return { ok: false, status: res.status, code };
  }

  return {
    status: (iotDevice, signal) => call('GET', `/api/screens/${iotDevice}/status`, undefined, signal),
    put: (iotDevice, png, signal) => call('PUT', `/api/screens/${iotDevice}`, png, signal),
  };
}

module.exports = { create };
