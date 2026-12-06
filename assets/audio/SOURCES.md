# 環境音アセットの出典（CC0 1.0）

`assets/audio/*.m4a` の音声ファイルはすべて **CC0 1.0（パブリックドメイン提供）** の実録音素材から、`scripts/prepare-audio.sh` で切り出し・ラウドネス正規化・AAC 96kbps エンコードして生成しています。

CC0 1.0 は権利表示の義務を課しませんが、出所の透明性と再生成可能性のため一覧を記録しています。

| アセット | 役割 | 元タイトル | 作者 | ライセンス | 出典 URL |
| --- | --- | --- | --- | --- | --- |
| `rain-bed.m4a` | 雨（ベース） | Steady rain in Zeist | hz37 | CC0 1.0 | https://freesound.org/people/hz37/sounds/393728 |
| `rain-drop-1..4.m4a` | 雨（雨粒・軒下） | rain - drops on porch.wav | Anthousai | CC0 1.0 | https://freesound.org/people/Anthousai/sounds/398740 |
| `fire-bed.m4a` | 焚き火（ベース） | fire crackles | florianreichelt | CC0 1.0 | https://freesound.org/people/florianreichelt/sounds/563766 |
| `fire-crackle-1..5.m4a` | 焚き火（パチパチ） | Fire Crackling 01.wav | kingsrow | CC0 1.0 | https://freesound.org/people/kingsrow/sounds/181563 |
| `river-bed.m4a` | 川（ベース） | Murmuring Stream | borralbi | CC0 1.0 | https://freesound.org/people/borralbi/sounds/337614 |
| `river-splash-1..3.m4a` | 川（水はね） | Stream River Water Up Close | jackthemurray | CC0 1.0 | https://freesound.org/people/jackthemurray/sounds/433589 |
| `waves-bed.m4a` | 波（遠景の潮騒） | Ocean Noise - Surf | amholma | CC0 1.0 | https://freesound.org/people/amholma/sounds/372181 |
| `waves-crash-1..3.m4a` | 波（寄せ・砕け・引き波） | Waves of Hawaii | florianreichelt | CC0 1.0 | https://freesound.org/people/florianreichelt/sounds/450755 |
| `wind-bed.m4a` | 風（木々のざわめき） | wind in the trees | deleted_user_229898 | CC0 1.0 | https://freesound.org/people/deleted_user_229898/sounds/150174 |
| `wind-gust-1..3.m4a` | 風（突風） | Polar Wind | Fission9 | CC0 1.0 | https://freesound.org/people/Fission9/sounds/521820 |
| `birds-bed.m4a` | 森の鳥（林の空気） | Birds In Spring (Scotland) | BurghRecords | CC0 1.0 | https://freesound.org/people/BurghRecords/sounds/463903 |
| `birds-chirp-1..5.m4a` | 森の鳥（さえずり） | Birds In The Morning | BurghRecords | CC0 1.0 | https://freesound.org/people/BurghRecords/sounds/554513 |
| `insects-bed.m4a` | 夜の虫（夜の森） | Sounds of the forest night.mp3 | Kingcornz | CC0 1.0 | https://freesound.org/people/Kingcornz/sounds/342369 |
| `insects-solo-1..3.m4a` | 夜の虫（コオロギ） | cricket | FunkApache | CC0 1.0 | https://freesound.org/people/FunkApache/sounds/393389 |
| `thunder-1.m4a` | 遠い雷鳴 #1 | Distant Thunder 3 | Fission9 | CC0 1.0 | https://freesound.org/people/Fission9/sounds/581124 |
| `thunder-2.m4a` | 遠い雷鳴 #2 | peal of thunder - distant | bastipictures | CC0 1.0 | https://freesound.org/people/bastipictures/sounds/243782 |
| `thunder-3..4.m4a` | 遠い雷鳴 #3・#4 | Blast of thunder. Rolling thunder. distant booms. WAV.wav | carthny | CC0 1.0 | https://freesound.org/people/carthny/sounds/494027 |
| `city-bed.m4a` | 街の気配 | Downtown LA, Little Tokyo, late night semi distant traffic.wav | janbezouska | CC0 1.0 | https://freesound.org/people/janbezouska/sounds/330427 |

## 再生成方法

```sh
./scripts/prepare-audio.sh
```
