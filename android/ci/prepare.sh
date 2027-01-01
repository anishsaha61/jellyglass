#!/usr/bin/env bash
# Private CA, server certificate for the emulator's name for this machine, a test film, a poster.
set -euo pipefail
mkdir -p "$1"; cd "$1"
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -keyout ca.key -out ca.crt -subj "/CN=CI private CA" -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=ci" 2>/dev/null
printf 'subjectAltName=IP:10.0.2.2\nextendedKeyUsage=serverAuth\n' > ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 30 -extfile ext -out server.crt 2>/dev/null
cat server.key server.crt > server.pem
# Android names user CAs by this hash.
cp ca.crt "$(openssl x509 -in ca.crt -noout -subject_hash_old).0"
for i in $(seq 0 59); do
  printf '%d\n00:%02d:%02d,000 --> 00:%02d:%02d,900\nSubtitle %d from the file\n\n' $((i + 1)) $((i * 3 / 60)) $((i * 3 % 60)) $((i * 3 / 60)) $((i * 3 % 60 + 2)) $((i + 1))
done > s.srt
ffmpeg -v error -y -f lavfi -i testsrc2=s=640x360:r=24:d=180 -f lavfi -i sine=440:d=180 -f lavfi -i sine=880:d=180 -i s.srt \
  -map 0:v -map 1:a -map 2:a -map 3:s -c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 48 -c:a aac -ac 2 -c:s srt \
  -metadata:s:a:0 language=eng -metadata:s:a:1 language=hin -metadata:s:s:0 language=eng video.mkv
# Thumbnails for scrubbing: one sheet of 10 x 10, every ten seconds.
ffmpeg -v error -y -i video.mkv -vf fps=1/10,scale=320:180,tile=10x10 -frames:v 1 -q:v 4 sheet.jpg
# What the server would send after converting the sound. Like Jellyfin's, its addresses hold the token.
mkdir -p hls
ffmpeg -v error -y -i video.mkv -map 0:v -map 0:a:0 -c copy -t 60 -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_type fmp4 hls/main.m3u8
printf '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,CODECS="avc1.42c01e,mp4a.40.2",RESOLUTION=640x360,FRAME-RATE=24\nmain.m3u8?ApiKey=ci-token\n' > hls/master.m3u8
convert -size 400x600 gradient:'#ff5a3c-#24106e' -fill '#ffd36b' -draw 'circle 280,180 280,90' poster.jpg
convert -size 1280x720 gradient:'#0f6b7a-#1b1035' -fill '#ffd36b' -draw 'circle 960,230 960,90' -fill '#123a4a' -draw 'polygon 0,720 360,330 720,720' -draw 'polygon 420,720 800,420 1280,720' backdrop.jpg
