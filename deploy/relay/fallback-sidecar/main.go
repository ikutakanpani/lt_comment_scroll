// fallback-sidecar: 機能2 T2-Go パススルー送出。
// 発表者ブラウザが WebCodecs で H.264 エンコードしたチャンクを WSS /ingest で受け、
// LiveKit Go SDK の LocalSampleTrack へ無変換(WriteSample)で publish する。
// VM1(LiveKit SFU 同居)で常駐。詳細は doc/02_design/webrtc_fallback_spec.md。
package main

import (
	"encoding/binary"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/gorilla/websocket"
	"github.com/livekit/protocol/livekit"
	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

type handshake struct {
	URL    string `json:"url"`
	Token  string `json:"token"`
	Room   string `json:"room"`
	Codec  string `json:"codec"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
	FPS    int    `json:"fps"`
}

var upgrader = websocket.Upgrader{
	CheckOrigin:     func(r *http.Request) bool { return true },
	ReadBufferSize:  64 * 1024,
	WriteBufferSize: 4 * 1024,
}

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func envInt(k string, def int) int {
	if v := os.Getenv(k); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

func envDur(k string, def time.Duration) time.Duration {
	if v := os.Getenv(k); v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			return d
		}
	}
	return def
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func writeErr(c *websocket.Conn, code string) {
	_ = c.WriteMessage(websocket.TextMessage, []byte(`{"ok":false,"code":"`+code+`"}`))
}

func main() {
	listen := env("FB_LISTEN", ":8090")
	maxFrame := envInt("FB_MAX_FRAME_BYTES", 2*1024*1024)
	idle := envDur("FB_IDLE_TIMEOUT", 10*time.Second)

	http.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	http.HandleFunc("/ingest", func(w http.ResponseWriter, r *http.Request) {
		handleIngest(w, r, maxFrame, idle)
	})

	log.Printf("[fallback-sidecar] listening on %s (maxFrame=%d idle=%s)", listen, maxFrame, idle)
	log.Fatal(http.ListenAndServe(listen, nil))
}

func handleIngest(w http.ResponseWriter, r *http.Request, maxFrame int, idle time.Duration) {
	c, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer c.Close()
	c.SetReadLimit(int64(maxFrame) + 1024)

	// ---- ハンドシェイク(最初の 1 テキスト) ----
	_ = c.SetReadDeadline(time.Now().Add(15 * time.Second))
	mt, data, err := c.ReadMessage()
	if err != nil || mt != websocket.TextMessage {
		writeErr(c, "BAD_HANDSHAKE")
		return
	}
	var hs handshake
	if err := json.Unmarshal(data, &hs); err != nil || hs.Token == "" || hs.URL == "" {
		writeErr(c, "BAD_HANDSHAKE")
		return
	}

	// ---- LiveKit へ join ----
	room, err := lksdk.ConnectToRoomWithToken(hs.URL, hs.Token, &lksdk.RoomCallback{}, lksdk.WithAutoSubscribe(false))
	if err != nil {
		log.Printf("[ingest] connect failed: %v", err)
		writeErr(c, "LK_CONNECT_FAILED")
		return
	}
	defer room.Disconnect()

	track, err := lksdk.NewLocalSampleTrack(webrtc.RTPCodecCapability{
		MimeType:  webrtc.MimeTypeH264,
		ClockRate: 90000,
	})
	if err != nil {
		writeErr(c, "TRACK_FAILED")
		return
	}
	if _, err := room.LocalParticipant.PublishTrack(track, &lksdk.TrackPublicationOptions{
		Name:   "screen",
		Source: livekit.TrackSource_SCREEN_SHARE,
	}); err != nil {
		log.Printf("[ingest] publish failed: %v", err)
		writeErr(c, "PUBLISH_FAILED")
		return
	}
	_ = c.WriteMessage(websocket.TextMessage, []byte(`{"ok":true}`))
	log.Printf("[ingest] publishing room=%s identity=%s", hs.Room, room.LocalParticipant.Identity())

	// ---- フレームループ(バイナリ: 12B ヘッダ + Annex-B) ----
	var lastTs int64 = -1
	frameDur := time.Second / time.Duration(maxInt(hs.FPS, 1))
	for {
		_ = c.SetReadDeadline(time.Now().Add(idle))
		mt, msg, err := c.ReadMessage()
		if err != nil {
			log.Printf("[ingest] read end: %v", err)
			return
		}
		if mt != websocket.BinaryMessage || len(msg) < 12 {
			continue
		}
		if len(msg)-12 > maxFrame {
			_ = c.WriteMessage(websocket.TextMessage, []byte(`{"warn":"FRAME_TOO_LARGE"}`))
			continue
		}
		ts := int64(binary.BigEndian.Uint64(msg[4:12])) // microseconds
		payload := msg[12:]
		dur := frameDur
		if lastTs >= 0 && ts > lastTs {
			dur = time.Duration(ts-lastTs) * time.Microsecond
		}
		lastTs = ts
		if err := track.WriteSample(media.Sample{Data: payload, Duration: dur}, nil); err != nil {
			log.Printf("[ingest] write sample err: %v", err)
			return
		}
	}
}
