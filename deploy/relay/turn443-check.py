#!/usr/bin/env python3
"""中継サーバの確かめ: 443 の TLS の口で、TURN が応えるか（doc/v2/07_media_servers.md §20.6）。

  python3 turn443-check.py <ホスト名> [<ホスト名> ...]

外の機械（443 へ出られれば足りる。Python 3 だけで動く）から、TLS でつないで
  1) STUN の Binding      → 応答が返る（前段が、最初の 1 バイトで TURN の側へ振り分けている）
  2) TURN の Allocate（資格なし）→ 401 の誤りが返る（振り分けた先が、資格を求める TURN である）
を見る。どちらも通れば「合格」。資格は送らない（中継の割り当てはしない）。
映像が実際に通るかは、ブラウザで確かめる（§20.6。この確かめは、口と振り分けまで）。
"""
import os
import socket
import ssl
import struct
import sys

MAGIC = b"\x21\x12\xa4\x42"


def ask(host, mtype, attrs=b""):
    """TLS でつないで STUN の要求を 1 つ送り、(応答の種類, 属性の並び) を返す。"""
    tid = os.urandom(12)
    raw = socket.create_connection((host, 443), timeout=6)
    with ssl.create_default_context().wrap_socket(raw, server_hostname=host) as s:
        s.settimeout(5)
        s.sendall(struct.pack("!HH", mtype, len(attrs)) + MAGIC + tid + attrs)
        data = b""
        while len(data) < 20:
            part = s.recv(2048)
            if not part:
                break
            data += part
        if len(data) < 20 or data[4:8] != MAGIC or data[8:20] != tid:
            raise ValueError("STUN の応答ではない: " + data[:16].hex())
        rtype, length = struct.unpack("!HH", data[:4])
        while len(data) < 20 + length:
            part = s.recv(2048)
            if not part:
                break
            data += part
        return rtype, data[20:20 + length]


def error_code(attrs):
    """属性の並びから ERROR-CODE（0x0009）を読む。無ければ None。"""
    i = 0
    while i + 4 <= len(attrs):
        t, n = struct.unpack("!HH", attrs[i:i + 4])
        if t == 0x0009 and n >= 4:
            return attrs[i + 6] * 100 + attrs[i + 7]
        i += 4 + n + (-n % 4)
    return None


def check(host):
    try:
        rtype, _ = ask(host, 0x0001)  # Binding
        if rtype != 0x0101:
            return False, "Binding の応答が違う（0x%04x）" % rtype
        # Allocate。REQUESTED-TRANSPORT = UDP(17)
        rtype, attrs = ask(host, 0x0003, struct.pack("!HHBBBB", 0x0019, 4, 17, 0, 0, 0))
        code = error_code(attrs)
        if rtype == 0x0113 and code == 401:
            return True, "STUN の応答あり・TURN が資格を求める（401）"
        return False, "Allocate の応答が違う（0x%04x・誤り %s）" % (rtype, code)
    except Exception as e:  # つながらない・TLS の誤り・時間切れ
        return False, "%s: %s" % (type(e).__name__, e)


def main():
    hosts = sys.argv[1:]
    if not hosts:
        print(__doc__)
        return 2
    bad = 0
    for h in hosts:
        ok, msg = check(h)
        print("%s: %s — %s" % (h, "合格" if ok else "失敗", msg))
        bad += 0 if ok else 1
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
