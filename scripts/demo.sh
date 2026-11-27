#!/usr/bin/env bash
# CLI-level end-to-end demo: devnet -> profiles -> seller -> publish -> buy -> cmp.
# Everything is local; the "Lightning" payments are mocks (regtest invoices, no money moves).
set -euo pipefail
cd "$(dirname "$0")/.."
B=./bin/bmuse
D=.data/demo; rm -rf "$D"; mkdir -p "$D"
j() { node -e "const o=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(o$1)"; }

$B keygen > $D/artist.json; $B keygen > $D/producer.json; $B keygen > $D/seller.json; $B keygen > $D/buyer.json
ART_SK=$(j .sk < $D/artist.json); ART_PK=$(j .pk < $D/artist.json)
PRO_SK=$(j .sk < $D/producer.json); PRO_PK=$(j .pk < $D/producer.json)
SEL_SK=$(j .sk < $D/seller.json); SEL_PK=$(j .pk < $D/seller.json)
BUY_SK=$(j .sk < $D/buyer.json)

ffmpeg -hide_banner -loglevel error -y -f lavfi -i "sine=frequency=523:duration=45" -f lavfi -i "sine=frequency=659:duration=45" \
  -filter_complex amix=inputs=2 $D/song.flac

$B devnet --dir $D/net --relay-port 17777 --blossom-port 17778 --lnurl-port 17779 --user artist:$ART_PK --user producer:$PRO_PK > $D/devnet.log 2>&1 &
NET=$!
trap 'kill $NET ${SELLER:-} 2>/dev/null || true' EXIT
for i in $(seq 50); do [ -f $D/net/devnet.json ] && break; sleep 0.2; done
R=ws://127.0.0.1:17777; BL=http://127.0.0.1:17778; LN=http://127.0.0.1:17779

$B profile --sk $ART_SK --relay $R --name artist --lud16 artist@127.0.0.1:17779
$B profile --sk $PRO_SK --relay $R --name producer --lud16 producer@127.0.0.1:17779
$B profile --sk $BUY_SK --relay $R --name buyer --inbox $R

$B seller --sk $SEL_SK --relay $R --db $D/seller.sqlite --artist $ART_PK > $D/seller.log 2>&1 &
SELLER=$!
sleep 1

$B publish --sk $ART_SK --audio $D/song.flac --d summer-nights --title "Summer Nights" --artist "The Waves" --price 2100 \
  --blossom $BL --relay $R --seller $SEL_PK --seller-relay $R --seller-db $D/seller.sqlite \
  --zap $ART_PK:9:$R --zap $PRO_PK:1:$R --preview-seconds 20 | tee $D/publish.json
NADDR=$(j .naddr < $D/publish.json)
sleep 0.5

$B buy --sk $BUY_SK --track "$NADDR" --relay $R --mock-wallet $LN --out $D/bought.flac --preview-out $D/preview.mp3 --keystore $D/buyer-keys.json

cmp $D/song.flac $D/bought.flac && echo "DEMO OK: decrypted file is byte-identical to the original"
echo "preview: $(ffprobe -v error -show_entries format=duration -of csv=p=0 $D/preview.mp3)s  full: $(ffprobe -v error -show_entries format=duration -of csv=p=0 $D/bought.flac)s"
echo "--- seller log ---"; cat $D/seller.log
