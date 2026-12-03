# 同梱している他者の成果物とライセンス

LT Comment Scroll 自体のライセンスは [LICENSE](LICENSE)（MIT）です。
このリポジトリには、次の他者の成果物を**ファイルとして同梱**しています。それぞれのライセンスに従って使ってください。
ライセンスの全文は [licenses/](licenses/) と、各ファイルのそばに置いています。

| 同梱しているファイル | 中身 | 版 | ライセンス | 全文 |
|---|---|---|---|---|
| `public/vendor/livekit-client.esm.mjs`・`.map` | [livekit-client](https://github.com/livekit/client-sdk-js)（LiveKit の JavaScript クライアント）の配布物。依存を束ねたものを、そのまま置いている | 2.23.0 | Apache-2.0 | [licenses/livekit-client-LICENSE.txt](licenses/livekit-client-LICENSE.txt) |
| `public/sd.js` | [@elgato-stream-deck/webhid](https://github.com/Julusian/node-elgato-stream-deck) と、その依存（下の 5 つ）を esbuild で 1 つに束ねたもの | 7.9.0 | MIT | [licenses/elgato-stream-deck-LICENSE.txt](licenses/elgato-stream-deck-LICENSE.txt) |
| （`public/sd.js` の中） | @elgato-stream-deck/core | 7.9.0 | MIT | 同上（著作権表記は同じ） |
| （`public/sd.js` の中） | [tslib](https://github.com/microsoft/tslib) | 2.8.x | 0BSD | [licenses/tslib-LICENSE.txt](licenses/tslib-LICENSE.txt) |
| （`public/sd.js` の中） | [p-queue](https://github.com/sindresorhus/p-queue) | 6.6.x | MIT | [licenses/p-queue-LICENSE.txt](licenses/p-queue-LICENSE.txt) |
| （`public/sd.js` の中） | [p-timeout](https://github.com/sindresorhus/p-timeout)・[p-finally](https://github.com/sindresorhus/p-finally)（p-queue の依存） | 3.2.x・1.0.x | MIT | [licenses/p-timeout-LICENSE.txt](licenses/p-timeout-LICENSE.txt)・[licenses/p-finally-LICENSE.txt](licenses/p-finally-LICENSE.txt) |
| （`public/sd.js` の中） | [eventemitter3](https://github.com/primus/eventemitter3) | 5.0.x・4.0.x | MIT | [licenses/eventemitter3-LICENSE.txt](licenses/eventemitter3-LICENSE.txt) |
| `public/js/qrcode.mjs` | QR Code Generator for JavaScript（Kazuhiko Arase）。ES モジュールの形にしたもの | — | MIT | ファイルの冒頭の表記 |
| `assets/fonts/SourceHanSansJP-Bold.otf` | Source Han Sans（源ノ角ゴシック）JP Bold（Adobe）。発表者モニターの画面の描画に使う | — | SIL Open Font License 1.1 | [assets/fonts/SourceHanSansJP-LICENSE.txt](assets/fonts/SourceHanSansJP-LICENSE.txt) |

## 補足

- 「QR コード」は株式会社デンソーウェーブの登録商標です。
- Stream Deck は Elgato（Corsair）の商標です。このソフトウェアは Elgato の製品ではありません。
- `npm ci` で入るライブラリ（`package.json`・`preview-transcoder/package.json` の依存）は、このリポジトリには同梱していません。それぞれのライセンスは、入れた後の `node_modules/` の中にあります。
- 版を上げて同梱のファイルを差し替えるときは、この表と [licenses/](licenses/) も合わせて直してください。
