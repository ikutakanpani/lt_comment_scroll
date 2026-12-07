// 画面の試験用の偽の livekit-client（つないだ部屋を globalThis.__livekit に記録するだけ）。
export const RoomEvent = Object.freeze({
  TrackSubscribed: 'trackSubscribed', TrackUnsubscribed: 'trackUnsubscribed', Disconnected: 'disconnected',
});
export const Track = Object.freeze({
  Kind: { Video: 'video', Audio: 'audio' },
  Source: { ScreenShare: 'screen_share', ScreenShareAudio: 'screen_share_audio', Camera: 'camera' },
});
export const DisconnectReason = Object.freeze({ DUPLICATE_IDENTITY: 2 });
// このブラウザが AV1・VP9 で送れるか（試験が __livekit.noAV1・noVP9 を置けば「送れない」）
export const supportsAV1 = () => !(globalThis.__livekit && globalThis.__livekit.noAV1);
export const supportsVP9 = () => !(globalThis.__livekit && globalThis.__livekit.noVP9);

const log = () => {
  if (!globalThis.__livekit) globalThis.__livekit = { connects: [], disconnects: 0 };
  return globalThis.__livekit;
};

export class Room {
  constructor(opts) {
    this.opts = opts;
    this.handlers = new Map();
    this.remoteParticipants = new Map();
    // 送出（publishTrack）: 渡された設定を記録する。試験が __livekit.stats を置いていれば、送出の統計として返す
    this.localParticipant = {
      publishTrack: async (track, opts) => {
        const l = log();
        (l.publishes || (l.publishes = [])).push({ track, opts });
        return { track: { getRTCStatsReport: async () => l.stats || new Map() } };
      },
    };
  }

  on(ev, fn) {
    this.handlers.set(ev, fn);
    return this;
  }

  async connect(url, token) {
    // globalThis.__livekit.failConnect = true の間は、つなげない（中継サーバに届かない。つなごうとした記録は残す）
    const l = log();
    l.connects.push({ url, token, room: this, failed: !!l.failConnect });
    if (l.failConnect) throw new Error('could not establish signal connection');
  }

  /** 試験から LiveKit の出来事を起こす（例: emit('trackSubscribed', track, publication)） */
  emit(ev, ...args) {
    const fn = this.handlers.get(ev);
    if (fn) fn(...args);
  }

  async disconnect() {
    log().disconnects += 1;
  }
}
