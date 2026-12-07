// 合成（stage-compositor/src/mixer.mjs）の試験用の、偽の @livekit/rtc-node（中継サーバへはつながない）。
// rtc-loader.mjs が、mixer.mjs の import をここへ差し替える。試験は world で出来事を起こし、様子を見る。
// 実物（1.2.3）の、点検で効いていた動きをまねる:
//   - VideoStream は、取り消す（cancel）まで全体の置き場につながったまま（部屋を切っても・購読が外れても、終わらない）
//   - Room.disconnect() は、つながっていなければ何もしないで戻る（サーバの側から切られた後は、受け口を外さない）
//   - 幅・高さが奇数の I420 は、色の面が (幅+1)/2 × (高さ+1)/2
import { EventEmitter } from 'node:events';

export const RoomEvent = Object.freeze({ TrackSubscribed: 'trackSubscribed', TrackUnsubscribed: 'trackUnsubscribed', Disconnected: 'disconnected' });
export const TrackKind = Object.freeze({ KIND_AUDIO: 1, KIND_VIDEO: 2 });
export const VideoBufferType = Object.freeze({ RGBA: 0, I420: 5 });
export const VideoCodec = Object.freeze({ VP8: 0, H264: 1, AV1: 2, VP9: 3, H265: 4 });

export const world = {
  /** @type {Room[]} 作られた部屋（作られた順） */
  rooms: [],
  /** 開いたままの VideoStream（取り消されていないもの） */
  streams: new Set(),
  connectDelayMs: 2,
  failNext: 0, // この回数だけ、次からの接続を失敗させる
  hangDisconnect: false, // true なら、disconnect() が返らない
  reset() {
    world.rooms = [];
    world.streams = new Set();
    world.connectDelayMs = 2;
    world.failNext = 0;
    world.hangDisconnect = false;
  },
  /** つながっている部屋（部屋の名前で絞れる） */
  connected: (name) => world.rooms.filter((r) => r.connected && (!name || r.name === name)),
};

export class Room extends EventEmitter {
  constructor() {
    super();
    this.connected = false;
    this.name = null;
    this.token = null;
    // 送出の側（encoder-worker.mjs）: 公開は、できたことにするだけ
    this.localParticipant = {
      publishTrack: async (track) => ({ sid: `PUB_${track.name}`, track }),
      unpublishTrack: async () => {},
    };
    world.rooms.push(this);
  }

  /** 試験では、URL の代わりに「url|部屋の名前」が分かるように、トークンに部屋の名前を入れて渡す（token = 'tok:<部屋>'） */
  async connect(url, token) {
    this.url = url;
    this.token = token;
    this.name = String(token).replace(/^tok:/, '');
    await new Promise((r) => setTimeout(r, world.connectDelayMs));
    if (world.failNext > 0) { world.failNext -= 1; throw new Error('接続できません（試験）'); }
    this.connected = true;
  }

  async disconnect() {
    if (!this.connected) return;
    if (world.hangDisconnect) { await new Promise(() => {}); }
    this.connected = false;
    this.removeAllListeners();
  }

  // ---- ここから下は試験用 ----
  /** 映像が 1 本入った（購読できた） */
  publish(sid) {
    const track = {
      kind: TrackKind.KIND_VIDEO, sid, controllers: new Set(),
      push(frame) { for (const c of this.controllers) c.enqueue({ frame }); },
    };
    this.emit(RoomEvent.TrackSubscribed, track);
    return track;
  }

  /** その映像が外れた */
  unpublish(track) { this.emit(RoomEvent.TrackUnsubscribed, track); }

  /** サーバの側から切られた */
  serverDisconnect() {
    this.connected = false;
    this.emit(RoomEvent.Disconnected);
  }
}

export class VideoStream extends ReadableStream {
  constructor(track) {
    let ctl = null;
    super({
      start(c) { ctl = c; track.controllers.add(c); world.streams.add(c); },
      cancel() { track.controllers.delete(ctl); world.streams.delete(ctl); },
    });
  }
}

// ---------- 送出の側（符号化の子プロセス encoder-worker.mjs が使う分） ----------
// 本物の子プロセスを、この偽物を読ませて起動する試験（encoder.test.js）のため。符号化へ渡された絵（captureFrame）は、
// 中身の要約（先頭・末尾・全部の和）を、親（試験）へ知らせる（{type: 'test:frame'}。合成プログラムの親側は、知らない種類として読み飛ばす）
export const TrackSource = Object.freeze({ SOURCE_CAMERA: 1, SOURCE_SCREENSHARE: 3 });
export class TrackPublishOptions {
  constructor(o) { Object.assign(this, o); }
}
export class VideoFrame {
  constructor(data, width, height, type) { this.data = data; this.width = width; this.height = height; this.type = type; }
}
export class VideoSource {
  constructor(width, height) { this.width = width; this.height = height; this.closed = false; }

  captureFrame(vf) {
    if (this.closed) throw new Error('VideoSource is closed');
    if (!process.env.ENCODER_CONFIG || typeof process.send !== 'function') return;
    let sum = 0;
    for (let i = 0; i < vf.data.length; i++) sum = (sum + vf.data[i]) >>> 0;
    process.send({ type: 'test:frame', len: vf.data.length, first: vf.data[0], last: vf.data[vf.data.length - 1], sum, width: vf.width, height: vf.height });
  }

  async close() { this.closed = true; }
}
export class LocalVideoTrack {
  static createVideoTrack(name, source) { return { name, source }; }
}

/** 受信した絵（I420。明るさは y で塗る）。奇数の大きさは、実物と同じ並び */
export function frame(width, height, y = 100) {
  const cw = (width + 1) >> 1;
  const ch = (height + 1) >> 1;
  const data = new Uint8Array(width * height + 2 * cw * ch);
  data.fill(y, 0, width * height);
  data.fill(128, width * height);
  return { type: VideoBufferType.I420, width, height, data, convert() { return this; } };
}
