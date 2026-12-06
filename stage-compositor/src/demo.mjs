// 試験用の映像で動かす（本番 LT につながない）。仕様: doc/v2/15_server_compose_test.md §5.7
//
// KIOSK_KEY が空のときの動き。自己診断と同じ試験用の映像（動く帯と、左上に時刻の印）を試験用の中継サーバへ送り、
// それを演目の映像・演者 PIP として重ねる。確認用ページ・証明書・端末ごとのコーデックの対応を、本番に触れずに確かめられる。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { ROOT } from './config.mjs';
import { signToken } from './tokens.mjs';

export function startDemo({ cfg, log }) {
  const run = 'demo';
  let stopped = false;
  let child = null;
  const start = () => {
    if (stopped) return;
    child = spawn(process.execPath, [path.join(ROOT, 'selftest.mjs'), '--role', 'pub', '--run', run, '--base', String(Date.now())], {
      env: { ...process.env, LK_DISABLE_NVDEC: '1' }, stdio: ['ignore', 'ignore', 'inherit'],
    });
    child.on('exit', () => { if (!stopped) { log('試験用の映像の送り出しが止まりました。起動し直します'); setTimeout(start, 3000); } });
  };
  start();
  const canvas = createCanvas(960, 540);
  const g = canvas.getContext('2d');
  g.strokeStyle = 'rgba(255, 200, 0, 0.9)';
  g.lineWidth = 12;
  g.strokeRect(6, 6, 948, 528);
  g.fillStyle = 'rgba(0, 60, 120, 0.6)';
  g.fillRect(40, 420, 360, 90);
  g.fillStyle = '#fff';
  g.font = '36px sans-serif';
  g.fillText('TEST OVERLAY', 60, 478);
  const png = canvas.toBuffer('image/png');
  return {
    source: {
      fetchViewToken: async (body) => {
        const room = `selftest-${body.kind === 'camera' ? 'cam' : 'src'}-${run}`;
        return { url: cfg.livekit.url, room, token: signToken(cfg.livekit, { identity: `demo-view-${Math.random().toString(36).slice(2, 8)}`, room, subscribe: true }) };
      },
      fetchImage: async () => png,
    },
    scene: {
      trackId: 'demo',
      program: { id: 'demo', title: '試験用の映像', sourceKind: 'screen', sourceDeviceId: null, overlayVisible: true, cameraPipVisible: true },
      camera: {
        enabled: true, pipEnabled: true, cutEnabled: false, cut: false, live: true, source: { kind: 'browser', deviceId: null },
        pip: { x: 70, y: 62, w: 25 }, crop: { x: 20, y: 10, w: 60, h: 80 },
      },
      overlay: { hasImage: true, imageUrl: '/demo.png', x: 0, y: 50, w: 50, h: 50 },
    },
    stop() { stopped = true; if (child) child.kill('SIGTERM'); },
  };
}
