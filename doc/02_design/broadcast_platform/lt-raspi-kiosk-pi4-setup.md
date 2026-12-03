# LT キオスク端末 構築手順（Raspberry Pi 4 / Pi 400 / CM4）

> **v2 との関係**: この文書は v1（タグ `v1-final`）の記録として残します。v2 では [08_devices.md](../../v2/08_devices.md)（v2 のデバイス（キオスクは §7。URL とキーは v1 と同じ））に置き換わりました。仕様書群の入口は [doc/v2/](../../v2/README.md)。

作成: 2026-10-27 / 仕様: `lt-raspi-kiosk-spec.md` §6（3B+ で検証済みの内容を Pi 4 向けに実行順で並べたもの）
構成: Raspberry Pi OS Lite 64-bit（Trixie）+ cage + Pi OS 版 Chromium / H.264 HW デコード / 音声なし / 翻訳抑止 / 透明カーソル / プロファイル tmpfs / journald volatile / Overlay FS

## 0. 用意するもの
- Pi 4 系（RAM **2GB 以上**。1GB は 3B+ 相当の扱い）、公式 5V/3A USB-C 電源
- microSD（High Endurance 系、16GB 以上）または USB SSD（Pi 4 は USB ブート可。起動が速く電源断にも強い）
- micro-HDMI ケーブル。**HDMI0（USB-C 電源に近い側）**に接続する
- 有線 LAN（推奨）
- admin で発行したこの端末のデバイスキー

以下は SSH から実施。ユーザ名を `pi` と表記（実名に読み替え）。

## 1. 書き込み（Raspberry Pi Imager）
- OS: **Raspberry Pi OS Lite (64-bit)**
- カスタマイズ: ホスト名（例 `lt-screenviewer02`）、ユーザ `pi` とパスワード、**SSH 有効**、TZ `Asia/Tokyo`、ロケールは英語のままで可（Chromium は `--lang=ja`）、WiFi は必要なら
- 初回起動は cloud-init が設定を適用して自動で 1 回再起動することがある。SSH が通るまで待つ

## 2. 更新と EEPROM（Pi 4 固有）
```
sudo apt update && sudo apt full-upgrade -y
sudo rpi-eeprom-update -a        # 更新があれば次回起動時に適用される
sudo reboot
```
再起動後:
```
sudo rpi-eeprom-update           # "up to date" であること
sudo systemctl disable rpi-eeprom-update   # 毎回の起動チェックと不意の書換えを止める
vcgencmd get_throttled           # 0x0 であること（電源不足なら 0x50000 等）
```

## 3. パッケージ
```
sudo apt install -y --no-install-recommends cage
sudo apt install -y chromium rpi-chromium-mods fonts-noto-cjk fonts-noto-color-emoji
sudo usermod -aG video,render,input pi
apt-cache policy chromium | head -3     # +rpt 付きの Pi 版であること
```
任意（未検証・効果は要計測）: `00-rpi-vars` の `--force-renderer-accessibility` はキオスクに不要で renderer の負荷になる。
```
sudo sed -i 's/ --force-renderer-accessibility//' /etc/chromium.d/00-rpi-vars
```

## 4. ブート設定
```
sudo tee -a /boot/firmware/config.txt >/dev/null <<'EOF'

[all]
gpu_mem=128
disable_splash=1
boot_delay=0
initial_turbo=30
dtoverlay=disable-bt
EOF
sudo sed -i 's/^dtparam=audio=on/dtparam=audio=off/' /boot/firmware/config.txt
sudo sed -i '1 s/$/ quiet loglevel=3 consoleblank=0 video=HDMI-A-1:1920x1080@60D/' /boot/firmware/cmdline.txt
```
- `[pi4]` 既定の `arm_boost=1` / `max_framebuffers=2` / `dtoverlay=vc4-kms-v3d` は触らない
- HDMI1 側を使う場合だけ `video=HDMI-A-2:1920x1080@60D` にする

## 5. サービス整理
```
sudo systemctl disable --now bluetooth hciuart ModemManager NetworkManager-wait-online \
  apt-daily.timer apt-daily-upgrade.timer man-db.timer e2scrub_all.timer upower
sudo systemctl mask upower
sudo touch /etc/cloud/cloud-init.disabled   # 初回カスタマイズ適用後。以後の起動で cloud-init を走らせない
```
（無いユニットはエラーになるだけ。timesyncd / ssh / avahi は残す。swap は Trixie 標準の rpi-swap(zram) に任せる）

## 6. Chromium ポリシー（翻訳プロンプト抑止ほか）
```
sudo install -d /etc/chromium/policies/managed
sudo tee /etc/chromium/policies/managed/ltcs-kiosk.json >/dev/null <<'EOF'
{
  "TranslateEnabled": false,
  "DefaultBrowserSettingEnabled": false,
  "PasswordManagerEnabled": false,
  "BrowserSignin": 0,
  "MetricsReportingEnabled": false,
  "BackgroundModeEnabled": false,
  "PromotionsEnabled": false,
  "AutoplayAllowlist": ["https://lt.example.com"]
}
EOF
```

## 7. キオスク成果物
### 7.1 ディレクトリ・tmpfs・journald
```
sudo install -d -m0755 /opt/ltcs-kiosk
sudo install -d -m0700 -o pi -g pi /var/lib/ltcs-kiosk
echo "tmpfs /var/lib/ltcs-kiosk tmpfs size=64m,uid=$(id -u pi),gid=$(id -g pi),mode=0700,nosuid,nodev 0 0" | sudo tee -a /etc/fstab >/dev/null
sudo systemctl daemon-reload && sudo mount /var/lib/ltcs-kiosk
sudo install -d /etc/systemd/journald.conf.d
printf '[Journal]\nStorage=volatile\nRuntimeMaxUse=16M\n' | sudo tee /etc/systemd/journald.conf.d/ltcs-kiosk.conf >/dev/null
```

### 7.2 ランチャ
```
sudo tee /opt/ltcs-kiosk/start-kiosk.sh >/dev/null <<'EOF'
#!/bin/bash
set -u
: "${LTCS_KIOSK_URL:?LTCS_KIOSK_URL が未設定}"
PROFILE="${LTCS_KIOSK_PROFILE:-/var/lib/ltcs-kiosk/profile}"
ENC_URL=$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1],safe=""))' "$LTCS_KIOSK_URL")
exec cage -d -- chromium \
  --ozone-platform=wayland \
  --kiosk --noerrdialogs --disable-infobars --no-first-run \
  --disable-session-crashed-bubble --disable-features=TranslateUI \
  --lang=ja --mute-audio \
  --autoplay-policy=no-user-gesture-required \
  --password-store=basic \
  --check-for-update-interval=31536000 \
  --disk-cache-size=8388608 \
  --user-data-dir="$PROFILE" \
  "file:///opt/ltcs-kiosk/boot.html#${ENC_URL}"
EOF
sudo chmod 755 /opt/ltcs-kiosk/start-kiosk.sh
```

### 7.3 接続待ちページ
```
sudo tee /opt/ltcs-kiosk/boot.html >/dev/null <<'EOF'
<!doctype html><html lang="ja"><meta charset="utf-8"><title>LT Kiosk boot</title>
<style>*{cursor:none}html,body{margin:0;height:100%;background:#000;color:#777;font:4vmin sans-serif;display:flex;align-items:center;justify-content:center}</style>
<div id="m">接続中…</div>
<script>
const target = decodeURIComponent(location.hash.slice(1));
const probe = new URL('/kiosk', target).href;
let n = 0;
(async function go(){
  n++;
  try {
    await fetch(probe, {method:'HEAD', mode:'no-cors', cache:'no-store'});
    location.replace(target);
  } catch (e) {
    document.getElementById('m').textContent = '接続中… (' + n + ')';
    setTimeout(go, Math.min(1000 * n, 5000));
  }
})();
</script>
EOF
```

### 7.4 透明カーソルテーマ
```
sudo python3 - <<'EOF'
import struct, os
names = """default left_ptr arrow top_left_arrow left-arrow pointer pointing_hand hand hand1 hand2
openhand grab closedhand grabbing text xterm ibeam crosshair cross move fleur all-scroll wait watch
progress left_ptr_watch help question_arrow context-menu not-allowed crossed_circle forbidden no-drop
copy dnd-copy link alias dnd-link dnd-move dnd-none cell plus vertical-text zoom-in zoom-out
col-resize row-resize ew-resize ns-resize nesw-resize nwse-resize n-resize s-resize e-resize w-resize
ne-resize nw-resize se-resize sw-resize sb_h_double_arrow sb_v_double_arrow h_double_arrow v_double_arrow
top_side bottom_side left_side right_side top_left_corner top_right_corner bottom_left_corner
bottom_right_corner fd_double_arrow bd_double_arrow X_cursor size_all size_hor size_ver size_fdiag size_bdiag""".split()
hdr = struct.pack('<4sIII', b'Xcur', 16, 0x10000, 1)
toc = struct.pack('<III', 0xfffd0002, 24, 28)
img = struct.pack('<IIIIIIIII', 36, 0xfffd0002, 24, 1, 1, 1, 0, 0, 0) + struct.pack('<I', 0)
base = '/opt/ltcs-kiosk/icons'
d = os.path.join(base, 'default', 'cursors')
os.makedirs(d, exist_ok=True)
for n in names:
    open(os.path.join(d, n), 'wb').write(hdr + toc + img)
open(os.path.join(base, 'default', 'index.theme'), 'w').write('[Icon Theme]\nName=default\n')
alias = os.path.join(base, 'Adwaita')
if not os.path.islink(alias):
    os.symlink('default', alias)
EOF
ls /opt/ltcs-kiosk/icons/default/cursors | wc -l    # 80 前後
```

### 7.5 デバイスキーとユニット
```
printf 'LTCS_KIOSK_URL="https://lt.example.com/kiosk#k=<デバイスキー>"\n' | sudo tee /etc/default/ltcs-kiosk >/dev/null
sudo chmod 600 /etc/default/ltcs-kiosk

sudo tee /etc/systemd/system/ltcs-kiosk.service >/dev/null <<'EOF'
[Unit]
Description=LTCS kiosk (cage + chromium) on tty1
Conflicts=getty@tty1.service
After=systemd-user-sessions.service getty@tty1.service

[Service]
Type=simple
User=pi
PAMName=login
EnvironmentFile=/etc/default/ltcs-kiosk
Environment=WLR_LIBINPUT_NO_DEVICES=1 XCURSOR_PATH=/opt/ltcs-kiosk/icons XCURSOR_THEME=default XCURSOR_SIZE=24
ExecStartPre=-/bin/rm -rf /var/lib/ltcs-kiosk/profile
ExecStart=/opt/ltcs-kiosk/start-kiosk.sh
Restart=always
RestartSec=2
TTYPath=/dev/tty1
TTYReset=yes
TTYVHangup=yes
TTYVTDisallocate=yes
StandardInput=tty-fail
StandardOutput=journal
StandardError=journal
UtmpIdentifier=tty1
UtmpMode=user

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable ltcs-kiosk
```

## 8. 時刻（RTC は使わない）
`fake-hwclock` + `systemd-timesyncd` のまま。追加作業は無いが、会場ネットで NTP（123/UDP）が通ることを確認しておく。通らない会場なら:
```
sudo sed -i 's/^#\?NTP=.*/NTP=<ルータか lt ホストの IP>/' /etc/systemd/timesyncd.conf && sudo systemctl restart systemd-timesyncd
timedatectl | grep synchronized
```

## 9. 再起動して確認（必ず 2 回起動する）
```
sudo reboot
```
初回起動はプロファイル生成と I/O 集中で白画面のまま止まることがある（3B+ で実際に発生）。**もう一度再起動してから**判定する。
```
systemctl status ltcs-kiosk --no-pager                       # active。Tasks: 0 と ‣ は正常（PAM セッションへ移動するため）
ls -l /proc/$(pgrep -f -- --type=gpu-process)/fd | grep video   # /dev/video10 → H.264 HW デコード中
journalctl -b _UID=1000 -o cat | grep Modesetting            # 1920x1080 @ 60.000 Hz
journalctl -b -u ltcs-kiosk -o cat | grep -iE 'network service|gpu process'   # 空
findmnt /var/lib/ltcs-kiosk -o SOURCE,FSTYPE,SIZE            # tmpfs 64M
top -bn1 | head -15
systemd-analyze && systemd-analyze blame | head
```
目視: 映像が全画面、翻訳バブルなし、マウスを挿して動かしてもカーソルなし、音なし。電源 ON→映像までをストップウォッチで記録。
Pi 4 は GLES 3.1 なので `eglCreateContext ES 3.0 failed` のログは出ないはず（3B+ では出るが無害）。


## 10. Overlay FS（root RO + boot RO）— Pi 4 は標準
ここまでの変更が全部済んでから。
```
sudo raspi-config nonint enable_overlayfs     # overlayroot を入れて update-initramfs。数十秒〜1 分
sudo raspi-config nonint enable_bootro
sudo reboot
```
確認:
```
findmnt / -o SOURCE,FSTYPE                    # overlayroot / overlay
findmnt /boot/firmware -o OPTIONS             # ro
findmnt /var/lib/ltcs-kiosk -o FSTYPE         # tmpfs
df -h /                                       # upper(tmpfs) の使用量
free -m; cat /proc/swaps
```
「外す → 戻す」を本番前に 1 回通しておく:
```
sudo mount -o remount,rw /boot/firmware && sudo raspi-config nonint disable_overlayfs && sudo reboot
findmnt / -o FSTYPE                           # ext4
sudo mount -o remount,rw /boot/firmware && sudo raspi-config nonint enable_overlayfs && sudo reboot
findmnt / -o FSTYPE                           # overlay
```

## 11. ぶち切り試験と予備カード
- 映像表示中に電源を抜いて再投入を 3 回以上。毎回無操作で映像まで戻り、`journalctl -b | grep -i fsck` にエラーが無いこと
- 完成したカードを Imager/`dd` でクローンして予備にする（デバイスキー入りなので同一端末用）

## 12. Overlay 有効中に設定を変えるとき（再起動 1 回）
`/` への書き込みは RAM に行き再起動で消える。本物の root は `/media/root-ro`。
```
# デバイスキー・ホスト名など（本物の root を rw で chroot。exit で ro に戻る）
sudo overlayroot-chroot
nano /etc/default/ltcs-kiosk
exit
sudo reboot

# WiFi（RAM 上で接続確認してから写す）
sudo nmcli dev wifi connect '<SSID>' password '<PSK>'
sudo mount -o remount,rw /media/root-ro
sudo cp -a /etc/NetworkManager/system-connections/*.nmconnection /media/root-ro/etc/NetworkManager/system-connections/
sudo mount -o remount,ro /media/root-ro

# config.txt / cmdline.txt（overlay の外。次回起動から有効）
sudo mount -o remount,rw /boot/firmware && sudo nano /boot/firmware/config.txt && sudo mount -o remount,ro /boot/firmware
```
apt 更新・パッケージ追加は §10 の「外す → 作業 → 戻す」で行う。下層を直接書いたらすぐ再起動。

## 13. 2 台目以降（検証済みカードのイメージから複製）
方針:
- 複製元は §9〜11 を通した（Overlay 有効の）カード。設定は全部 `[all]` と root 側にあるので、同じイメージが 3B+ / Pi 4 どちらでも起動する。
- 個体差分は 5 つだけ: **hostname、/etc/hosts、デバイスキー、SSH ホスト鍵、machine-id**。それ以外（pi のパスワード、WiFi プロファイル、NM の secret_key、ポリシー、カーソルテーマ）は共有でよい。
- Overlay 有効のカードでは `/` への書き込みは RAM に行って消える。個体差分は **PC で第 2 パーティション（本物の root）を直接編集**するか（13.3、推奨）、起動後に `overlayroot-chroot` で書く（13.4）。SSH 鍵や machine-id を「消して自動再生成に任せる」のは Overlay 下では**毎回起動のたびに再生成**になるので不可。必ず本物の root に生成して置く。
- 先に admin で新端末を登録してデバイスキーを控える。

### 13.1 マスターのイメージ化（Linux PC + SD リーダ）
```
sudo poweroff                                   # マスターを停止してカードを抜く
# PC で
lsblk -o NAME,SIZE,MODEL,MOUNTPOINTS             # カードのデバイス名を確認（例 /dev/sdX。PC のディスクと間違えない）
sudo umount /dev/sdX?* 2>/dev/null
IMG=lt-kiosk-pi4-$(date +%Y%m%d).img
sudo dd if=/dev/sdX of=$IMG bs=4M status=progress conv=fsync
sha256sum $IMG | tee $IMG.sha256
```
サイズの違うカードにも書けるように縮める（推奨）。**`-s` は必須**（PiShrink が初回起動時の自動拡張を仕込まないようにする。Overlay 下では拡張が完走しない）:
```
curl -LO https://raw.githubusercontent.com/Drewsif/PiShrink/master/pishrink.sh && chmod +x pishrink.sh
sudo ./pishrink.sh -s $IMG
```

### 13.2 新しいカードへ書き込み
- Linux: `sudo dd if=$IMG of=/dev/sdY bs=4M status=progress conv=fsync`
- Windows/macOS: Raspberry Pi Imager → "Use custom" でこの .img を選ぶ。**OS カスタマイズは「いいえ」**（cloud-init は無効化済み。適用すると cmdline.txt に firstrun が仕込まれ、RO の boot 領域で毎回失敗して止まる）

縮めたイメージを書いたときは root を拡張しておく（Linux PC。Overlay を外して apt するときの空き確保）:
```
sudo parted /dev/sdY resizepart 2 100%
sudo e2fsck -f /dev/sdY2 && sudo resize2fs /dev/sdY2
```

### 13.3 個体差分の書き込み（Linux PC で本物の root を直接編集。推奨）
```
NEW=lt-screenviewer03; OLD=lt-screenviewer02; KEY='<新しいデバイスキー>'
sudo mount /dev/sdY2 /mnt                        # デスクトップが /media/<user>/rootfs に自動マウントした場合はそこを /mnt と読み替え
echo "$NEW" | sudo tee /mnt/etc/hostname >/dev/null
sudo sed -i "s/\b$OLD\b/$NEW/g" /mnt/etc/hosts
sudo sed -i "s|#k=[^\"]*\"|#k=$KEY\"|" /mnt/etc/default/ltcs-kiosk
grep -H . /mnt/etc/hostname /mnt/etc/hosts /mnt/etc/default/ltcs-kiosk     # 目視
sudo rm -f /mnt/etc/ssh/ssh_host_*
sudo ssh-keygen -A -f /mnt                       # /mnt/etc/ssh/ssh_host_* を新規生成
sudo rm -f /mnt/etc/machine-id && sudo systemd-machine-id-setup --root=/mnt
sudo rm -f /mnt/var/lib/systemd/random-seed      # 乱数シードの重複を避ける
sudo umount /mnt
```
boot パーティションは触らない（config.txt / cmdline.txt は共通。HDMI1 を使う個体だけ `video=HDMI-A-2` に変える）。

### 13.4 代替: Linux PC が無い場合は端末上で
Imager で書いたカードをそのまま起動すると**マスターのキーとホスト名で接続する**ので、マスターの電源を切った状態で行う。
```
ssh pi@<新端末のIP>                             # この時点のホスト鍵はマスターと同じ
sudo overlayroot-chroot                          # 本物の root を rw で chroot
NEW=lt-screenviewer03; OLD=lt-screenviewer02
echo "$NEW" > /etc/hostname
sed -i "s/\b$OLD\b/$NEW/g" /etc/hosts
nano /etc/default/ltcs-kiosk                     # 新しいキー
rm -f /etc/ssh/ssh_host_* && ssh-keygen -A
rm -f /etc/machine-id && systemd-machine-id-setup
rm -f /var/lib/systemd/random-seed
exit
sudo reboot
```
再起動後はホスト鍵が変わるので、踏み台側で `ssh-keygen -R <IP>` してから繋ぎ直す。

### 13.5 各台の初回起動後の確認
```
hostname; cat /etc/machine-id; ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub   # 全部マスターと違う
findmnt / -o FSTYPE; findmnt /boot/firmware -o OPTIONS      # overlay / ro
systemctl status ltcs-kiosk --no-pager
ls -l /proc/$(pgrep -f -- --type=gpu-process)/fd | grep video
```
- admin で新端末が接続し、意図した大会に括り付いていること
- Pi 4 の新基板は EEPROM を確認: `sudo rpi-eeprom-update`。更新があれば `sudo mount -o remount,rw /boot/firmware && sudo rpi-eeprom-update -a && sudo reboot`（サービスは disable のままでよい）
- 電源の抜き差し 1 回で復帰すること

### 13.6 イメージの管理
- `.img` と `.sha256` は NAS 等に保管（git には入れない）。マスターを変更したら（Chromium 更新・設定変更）イメージを取り直す。
- 作り直しの最短は「この手順書 §1〜§10 を新規に流す」ではなく「最新イメージ + 13.3」。
