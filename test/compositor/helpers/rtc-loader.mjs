// 合成の試験: 映像の部品（@livekit/rtc-node。ネイティブの部品で、試験の機械には入っていない）の読み込みを、偽物
// （fake-rtc-node.mjs）へ差し替える（node:module の register で使う。画面の試験の test/helpers/ui-loader.mjs と同じやり方）。
const FAKE = new URL('./fake-rtc-node.mjs', import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@livekit/rtc-node') return { url: FAKE, shortCircuit: true };
  return nextResolve(specifier, context);
}
