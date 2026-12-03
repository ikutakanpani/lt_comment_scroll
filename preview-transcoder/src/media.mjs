// 映像の受信 → 縮小・間引き → 送出（@livekit/rtc-node）。
// ソースのルームから元の映像（H.264 1080p など）を受信して復号し、小さい I420 に縮めて、
// プレビュー用ルームへ「トラック名＝ソースの識別子」で送出する。復号・符号化は SDK 内蔵（libwebrtc）。
import {
  Room, RoomEvent, TrackKind, TrackSource, TrackPublishOptions, VideoCodec,
  VideoBufferType, VideoFrame, VideoSource, VideoStream, LocalVideoTrack,
} from '@livekit/rtc-node';
import { scaleI420 } from './scale.mjs';

const CODECS = { vp8: VideoCodec.VP8, h264: VideoCodec.H264, vp9: VideoCodec.VP9 };

export function createMedia({ log = () => {}, codec = 'vp8' } = {}) {
  /** プレビュー用ルームへ接続する（送出側）。video = { width, height, fps, bitrate } */
  async function openOutput({ url, token, video }) {
    const room = new Room();
    const sources = new Map(); // id -> 状態
    const output = { closed: false };
    room.on(RoomEvent.Disconnected, () => { output.closed = true; });
    await room.connect(url, token, { autoSubscribe: false, dynacast: false });

    async function publish(st) {
      st.vsrc = new VideoSource(video.width, video.height);
      st.track = LocalVideoTrack.createVideoTrack(st.id, st.vsrc); // トラック名＝ソースの識別子
      const opts = new TrackPublishOptions({
        source: TrackSource.SOURCE_CAMERA,
        videoCodec: CODECS[String(codec).toLowerCase()] ?? VideoCodec.VP8,
        simulcast: false,
        videoEncoding: { maxBitrate: BigInt(video.bitrate), maxFramerate: video.fps },
      });
      st.pub = await room.localParticipant.publishTrack(st.track, opts);
    }

    async function unpublish(st) {
      const pub = st.pub;
      st.pub = null;
      if (pub) { try { await room.localParticipant.unpublishTrack(pub.sid); } catch (e) { /* 切断済みなど */ } }
      if (st.vsrc) { try { await st.vsrc.close(); } catch (e) { /* 無視 */ } st.vsrc = null; }
      st.track = null;
    }

    // 元の映像のフレームを読み、間引いて縮小し、送出する。元の映像が止まったら送出も止める。
    async function pump(st, track) {
      if (st.pumping) return;
      st.pumping = true;
      const interval = 1000 / video.fps;
      let last = 0;
      try {
        for await (const ev of new VideoStream(track)) {
          if (st.stopped) break;
          const now = performance.now();
          if (now - last < interval - 3) continue; // 受信は 24〜30fps、送出は video.fps
          last = now;
          let f = ev.frame;
          if (f.type !== VideoBufferType.I420) f = f.convert(VideoBufferType.I420);
          const data = scaleI420(f.data, f.width, f.height, video.width, video.height);
          if (!st.pub) await publish(st);
          if (st.stopped || !st.vsrc) break;
          st.vsrc.captureFrame(new VideoFrame(data, video.width, video.height, VideoBufferType.I420));
          st.frames++;
          st.srcSize = `${f.width}x${f.height}`;
        }
      } catch (e) {
        if (!st.stopped) log(`${st.id}: 映像の処理でエラー: ${e.message}`);
      } finally {
        st.pumping = false;
        await unpublish(st);
      }
    }

    output.addSource = async ({ id, url: srcUrl, token: srcToken }) => {
      const st = { id, room: new Room(), stopped: false, failed: false, pumping: false, frames: 0, pub: null, vsrc: null, track: null, srcSize: '' };
      st.room.on(RoomEvent.TrackSubscribed, (track) => { if (track.kind === TrackKind.KIND_VIDEO) pump(st, track); });
      st.room.on(RoomEvent.Disconnected, () => { if (!st.stopped) st.failed = true; });
      await st.room.connect(srcUrl, srcToken, { autoSubscribe: true, dynacast: false });
      sources.set(id, st);
    };

    output.removeSource = async (id) => {
      const st = sources.get(id);
      if (!st) return;
      sources.delete(id);
      st.stopped = true;
      try { await st.room.disconnect(); } catch (e) { /* 無視 */ }
      await unpublish(st);
    };

    /** そのソースのルームから切断されたか（つなぎ直しの判断用） */
    output.failed = (id) => { const st = sources.get(id); return !!(st && st.failed); };
    output.stats = () => Array.from(sources.values()).map((st) => ({ id: st.id, frames: st.frames, publishing: !!st.pub, srcSize: st.srcSize }));

    output.close = async () => {
      for (const id of Array.from(sources.keys())) await output.removeSource(id);
      output.closed = true;
      try { await room.disconnect(); } catch (e) { /* 無視 */ }
    };
    return output;
  }

  return { openOutput };
}
