// 合成の試験: 本物の子プロセス（stage-compositor/src/encoder-worker.mjs）を、映像の部品（@livekit/rtc-node）だけ偽物にして
// 起動するときに、node --import で読ませる（rtc-loader.mjs を登録する）。試験のプロセス自身は、mixer.test.js が直接登録する。
import { register } from 'node:module';

register('./rtc-loader.mjs', import.meta.url);
