// 画面の試験用の偽の livekit-client（つないだ部屋を globalThis.__livekit に記録するだけ）。
export const RoomEvent = Object.freeze({
  TrackSubscribed: 'trackSubscribed', TrackUnsubscribed: 'trackUnsubscribed', Disconnected: 'disconnected',
});
export const Track = Object.freeze({
  Kind: { Video: 'video', Audio: 'audio' },
  Source: { ScreenShare: 'screen_share', ScreenShareAudio: 'screen_share_audio', Camera: 'camera' },
});
export const DisconnectReason = Object.freeze({ DUPLICATE_IDENTITY: 2 });

const log = () => {
  if (!globalThis.__livekit) globalThis.__livekit = { connects: [], disconnects: 0 };
  return globalThis.__livekit;
};

export class Room {
  constructor(opts) {
    this.opts = opts;
    this.handlers = new Map();
    this.remoteParticipants = new Map();
    this.localParticipant = { publishTrack: async () => ({}) };
  }

  on(ev, fn) {
    this.handlers.set(ev, fn);
    return this;
  }

  async connect(url, token) {
    log().connects.push({ url, token, room: this });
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
