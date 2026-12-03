// 画面の試験: ページの JS（ES モジュール）の絶対パスの読み込みを差し替える（node:module の register で使う）。
//   /vendor/livekit-client.esm.mjs → 偽物（test/helpers/fake-livekit.mjs。配信サーバへはつながない）
//   /js/…                          → public/js/…
const PUBLIC = new URL('../../public/', import.meta.url);

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '/vendor/livekit-client.esm.mjs') {
    return { url: new URL('./fake-livekit.mjs', import.meta.url).href, shortCircuit: true };
  }
  if (specifier.startsWith('/js/')) return { url: new URL(specifier.slice(1), PUBLIC).href, format: 'module', shortCircuit: true };
  const r = await nextResolve(specifier, context);
  // public/ の JS はブラウザ向けの ES モジュール（package.json に type が無いので形式を教える）
  return r.url.startsWith(PUBLIC.href) ? { ...r, format: 'module' } : r;
}
