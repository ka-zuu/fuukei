#!/usr/bin/env bash
# CC0 実録音素材から Fuukei の配信用 .m4a アセットを生成・正規化するスクリプト。
# 依存: ffmpeg, ffprobe, curl
#
# 使い方:
#   ./scripts/prepare-audio.sh [RAW_CACHE_DIR]
#
# RAW_CACHE_DIR を省略した場合は /tmp/fuukei-audio-raw に元素材をキャッシュする。

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RAW_DIR="${1:-/tmp/fuukei-audio-raw}"
OUT_DIR="$ROOT/assets/audio"

mkdir -p "$RAW_DIR" "$OUT_DIR"

fetch_raw() {
  local name="$1"
  local url="$2"
  local dest="$RAW_DIR/$name.mp3"
  if [ ! -s "$dest" ]; then
    echo "Downloading $name ..."
    curl -fsSL -A "FuukeiAudioCurator/1.0" "$url" -o "$dest"
  fi
}

# 長尺素材（4秒以上: ベッド / 波 / 突風 / 雷）向け: 28Hz ハイパス + EBU R128 正規化 + AAC 96k
encode_long() {
  local src="$RAW_DIR/$1.mp3"
  local start="$2"
  local dur="$3"
  local out="$OUT_DIR/$4"
  local hp="${5:-28}"
  local target_i="${6:--18}"
  local fade_in="${7:-0.15}"
  local fade_out="${8:-0.25}"
  local fade_out_start
  fade_out_start="$(awk -v d="$dur" -v f="$fade_out" 'BEGIN { printf "%.3f", d - f }')"

  ffmpeg -hide_banner -loglevel error -y \
    -ss "$start" -t "$dur" -i "$src" \
    -af "highpass=f=${hp},loudnorm=I=${target_i}:TP=-1.5:LRA=11,afade=t=in:st=0:d=${fade_in},afade=t=out:st=${fade_out_start}:d=${fade_out}" \
    -c:a aac -b:a 96k -ar 48000 -ac 2 -movflags +faststart \
    "$out"
}

# 短尺ワンショット（4秒未満: 雨粒 / パチパチ / 水はね / 鳥 / 虫）向け:
# EBU R128 は3秒未満で不安定なため、実測ピークを -3dBFS 基準へ合わせる
encode_short() {
  local src="$RAW_DIR/$1.mp3"
  local start="$2"
  local dur="$3"
  local out="$OUT_DIR/$4"
  local hp="${5:-80}"
  local target_peak="${6:--3.0}"
  local fade_in="${7:-0.025}"
  local fade_out="${8:-0.08}"
  local fade_out_start
  fade_out_start="$(awk -v d="$dur" -v f="$fade_out" 'BEGIN { printf "%.3f", d - f }')"

  local max_vol
  max_vol="$(ffmpeg -hide_banner -ss "$start" -t "$dur" -i "$src" \
    -af "highpass=f=${hp},volumedetect" -f null - 2>&1 \
    | awk '/max_volume:/ { print $5; exit }')"
  local gain_db
  gain_db="$(awk -v m="${max_vol:--20}" -v t="$target_peak" 'BEGIN { g = t - m; if (g > 28) g = 28; if (g < -20) g = -20; printf "%.2f", g }')"

  ffmpeg -hide_banner -loglevel error -y \
    -ss "$start" -t "$dur" -i "$src" \
    -af "highpass=f=${hp},volume=${gain_db}dB,alimiter=limit=0.89:attack=2:release=40,afade=t=in:st=0:d=${fade_in},afade=t=out:st=${fade_out_start}:d=${fade_out}" \
    -c:a aac -b:a 96k -ar 48000 -ac 2 -movflags +faststart \
    "$out"
}

# --- CC0 実録音素材の取得（出典は assets/audio/SOURCES.md を参照） ---
fetch_raw rain_zeist      "https://cdn.freesound.org/previews/393/393728_123355-hq.mp3"
fetch_raw rain_porch      "https://cdn.freesound.org/previews/398/398740_5923045-hq.mp3"
fetch_raw fire_crackle2   "https://cdn.freesound.org/previews/563/563766_6253486-hq.mp3"
fetch_raw fire_crackle1   "https://cdn.freesound.org/previews/181/181563_1857065-hq.mp3"
fetch_raw river_murmur    "https://cdn.freesound.org/previews/337/337614_2774517-hq.mp3"
fetch_raw river_closeup   "https://cdn.freesound.org/previews/433/433589_5618682-hq.mp3"
fetch_raw waves_surf      "https://cdn.freesound.org/previews/372/372181_6128004-hq.mp3"
fetch_raw waves_hawaii    "https://cdn.freesound.org/previews/450/450755_6253486-hq.mp3"
fetch_raw wind_trees      "https://cdn.freesound.org/previews/150/150174_229898-hq.mp3"
fetch_raw wind_polar      "https://cdn.freesound.org/previews/521/521820_9395330-hq.mp3"
fetch_raw birds_spring    "https://cdn.freesound.org/previews/463/463903_7241289-hq.mp3"
fetch_raw birds_morning   "https://cdn.freesound.org/previews/554/554513_7241289-hq.mp3"
fetch_raw insects_night   "https://cdn.freesound.org/previews/342/342369_4804147-hq.mp3"
fetch_raw insects_cricket "https://cdn.freesound.org/previews/393/393389_3261030-hq.mp3"
fetch_raw thunder_fission "https://cdn.freesound.org/previews/581/581124_9395330-hq.mp3"
fetch_raw thunder_basti   "https://cdn.freesound.org/previews/243/243782_997601-hq.mp3"
fetch_raw thunder_carthny "https://cdn.freesound.org/previews/494/494027_8383609-hq.mp3"
fetch_raw city_tokyo      "https://cdn.freesound.org/previews/330/330427_3287894-hq.mp3"

echo "Encoding Phase 1 (rain, fire, river, waves, wind) ..."
# 雨
encode_long  rain_zeist    40.0  28.0 rain-bed.m4a 60 -18
encode_short rain_porch     0.7   0.9 rain-drop-1.m4a 180 -4.0
encode_short rain_porch     5.1   0.9 rain-drop-2.m4a 180 -4.0
encode_short rain_porch     9.6   0.9 rain-drop-3.m4a 180 -4.0
encode_short rain_porch    20.0   0.9 rain-drop-4.m4a 180 -4.0

# 焚き火
encode_long  fire_crackle2 17.0  26.0 fire-bed.m4a 35 -18
encode_short fire_crackle1  5.6   0.6 fire-crackle-1.m4a 200 -3.0 0.015 0.06
encode_short fire_crackle1  8.15  0.6 fire-crackle-2.m4a 200 -3.0 0.015 0.06
encode_short fire_crackle1 16.1   0.6 fire-crackle-3.m4a 200 -3.0 0.015 0.06
encode_short fire_crackle1 19.3   0.6 fire-crackle-4.m4a 200 -3.0 0.015 0.06
encode_short fire_crackle1 29.7   0.6 fire-crackle-5.m4a 200 -3.0 0.015 0.06

# 川
encode_long  river_murmur  24.0  28.0 river-bed.m4a 45 -18
encode_short river_closeup 17.5   1.5 river-splash-1.m4a 120 -5.0 0.08 0.15
encode_short river_closeup 34.5   1.5 river-splash-2.m4a 120 -5.0 0.08 0.15
encode_short river_closeup 50.3   1.5 river-splash-3.m4a 120 -5.0 0.08 0.15

# 波（途切れない潮騒ベッド＋寄せ・砕け・引き波の3バリエーション）
encode_long  waves_surf     1.5  26.0 waves-bed.m4a 30 -20
encode_long  waves_hawaii  21.5   7.5 waves-crash-1.m4a 28 -16 0.45 0.6
encode_long  waves_hawaii  65.0   7.5 waves-crash-2.m4a 28 -16 0.45 0.6
encode_long  waves_hawaii  76.0   7.5 waves-crash-3.m4a 28 -16 0.45 0.6

# 風（木々のざわめきベッド＋吹き抜ける突風3バリエーション）
encode_long  wind_trees    46.5  28.0 wind-bed.m4a 35 -19
encode_long  wind_polar     4.0   6.0 wind-gust-1.m4a 30 -16 0.5 0.6
encode_long  wind_polar    16.0   6.0 wind-gust-2.m4a 30 -16 0.5 0.6
encode_long  wind_polar    36.5   6.0 wind-gust-3.m4a 30 -16 0.5 0.6

echo "Encoding Phase 2 (birds, insects, thunder, city) ..."
# 森の鳥
encode_long  birds_spring  95.5  24.0 birds-bed.m4a 80 -22
encode_short birds_morning  1.8   2.2 birds-chirp-1.m4a 400 -4.0 0.08 0.18
encode_short birds_morning 21.6   2.2 birds-chirp-2.m4a 400 -4.0 0.08 0.18
encode_short birds_morning 66.8   2.2 birds-chirp-3.m4a 400 -4.0 0.08 0.18
encode_short birds_morning 86.6   2.2 birds-chirp-4.m4a 400 -4.0 0.08 0.18
encode_short birds_morning 146.8  2.2 birds-chirp-5.m4a 400 -4.0 0.08 0.18

# 夜の虫
encode_long  insects_night 16.5  26.0 insects-bed.m4a 150 -19
encode_short insects_cricket 28.0 2.0 insects-solo-1.m4a 400 -4.5 0.1 0.18
encode_short insects_cricket 35.6 2.0 insects-solo-2.m4a 400 -4.5 0.1 0.18
encode_short insects_cricket 45.4 2.0 insects-solo-3.m4a 400 -4.5 0.1 0.18

# 遠い雷鳴（ベッド無し・深めの低域を残す）
encode_long  thunder_fission 0.2  7.6 thunder-1.m4a 22 -15 0.2 0.5
encode_long  thunder_basti   2.5  8.0 thunder-2.m4a 22 -15 0.2 0.5
encode_long  thunder_carthny 4.8  8.0 thunder-3.m4a 22 -15 0.2 0.5
encode_long  thunder_carthny 19.5 8.0 thunder-4.m4a 22 -15 0.2 0.5

# 街の気配（深夜の穏やかな遠景）
encode_long  city_tokyo    108.0 28.0 city-bed.m4a 30 -19

echo "Done! Generated $(ls -1 "$OUT_DIR"/*.m4a | wc -l) files ($(du -sh "$OUT_DIR" | cut -f1))."
