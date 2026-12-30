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
convert -size 400x600 gradient:'#ff5a3c-#24106e' -fill '#ffd36b' -draw 'circle 280,180 280,90' poster.jpg
