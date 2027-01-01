#!/usr/bin/env bash
# Ubuntu cross build or Windows Git Bash + MinGW64. Does not publish.
set -euo pipefail
root=$(pwd)
out=${AUDIO_OUT:-$root/out/audio}
mkdir -p "$root/out"
mkdir "$out"
src=$out/sources
bin=$out/resources
mkdir -p "$src" "$bin/licenses"
cp scripts/build-audio.sh "$src/"
fetch() {
  local file=$src/${1##*/}
  if [[ -n ${SOURCE_DIR:-} ]]; then cp "$SOURCE_DIR/${1##*/}" "$file"; else
    curl -fLsS --retry 3 --proto '=https' --proto-redir '=https' -o "$file" "$1"
  fi
  printf '%s  %s\n' "$2" "${1##*/}" >> "$src/SHA256SUMS"
}
base=https://deb.debian.org/debian/pool/main
fetch "$base/libo/libogg/libogg_1.3.6.orig.tar.xz" 5c8253428e181840cd20d41f3ca16557a9cc04bad4a3d04cce84808677fa1061
fetch "$base/libv/libvorbis/libvorbis_1.3.7.orig.tar.gz" 0e982409a9c3fc82ee06e08205b1355e5c6aa4c36bca58146ef399621b0ce5ab
fetch "$base/l/lame/lame_3.100.orig.tar.gz" ddfe36cab873794038ae2c1210557ad34857a4b6bdc515785d1da9e175b1da1e
fetch "$base/o/opencore-amr/opencore-amr_0.1.6.orig.tar.gz" 483eb4061088e2b34b358e47540b5d495a96cd468e361050fae615b1809dc4a1
fetch https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz 8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e
(cd "$src" && sha256sum -c SHA256SUMS)
[[ ${1:-} != --verify-only ]] || exit 0
work=$(mktemp -d)
prefix=$work/local
host=x86_64-w64-mingw32
cross=$host-
jobs=${JOBS:-$(nproc)}
if [[ $(uname -s) == MINGW* ]]; then
  cross=
  [[ $(gcc -dumpmachine | tr -d '\r') == "$host" ]]
fi
export PKG_CONFIG_LIBDIR=$prefix/lib/pkgconfig PKG_CONFIG_PATH=
export CC=${cross}gcc CXX=${cross}g++ AR=${cross}ar RANLIB=${cross}ranlib
export CFLAGS='-Os -ffunction-sections -fdata-sections' CXXFLAGS='-Os -ffunction-sections -fdata-sections'
export CPPFLAGS="-I$prefix/include" LDFLAGS="-L$prefix/lib -static -static-libgcc"
for archive in "$src"/*.tar.*; do
  if [[ -z $cross ]]; then
    /c/Windows/System32/tar.exe -xf "$archive" -C "$work"
  else
    tar -xf "$archive" -C "$work"
  fi
done
lib() (
  cd "$work/$1"; shift
  ./configure --host="$host" --prefix="$prefix" --disable-shared --enable-static "$@"
  make -j"$jobs"
  make install
)
lib libogg-1.3.6
lib libvorbis-1.3.7 --disable-oggtest --disable-docs --disable-examples
lib lame-3.100 --disable-frontend --disable-decoder --disable-nasm
if [[ -z $cross ]]; then
  lib opencore-amr-0.1.6 --build=x86_64-pc-msys --disable-examples
else
  lib opencore-amr-0.1.6 --disable-examples
fi
cp "$work/libogg-1.3.6/COPYING" "$bin/licenses/ogg.txt"
cp "$work/libvorbis-1.3.7/COPYING" "$bin/licenses/vorbis.txt"
cp "$work/lame-3.100/COPYING" "$bin/licenses/lame.txt"
cp "$work/lame-3.100/LICENSE" "$bin/licenses/lame-notice.txt"
cp "$work/opencore-amr-0.1.6/LICENSE" "$bin/licenses/opencore.txt"
cp "$work/opencore-amr-0.1.6/opencore/NOTICE" "$bin/licenses/opencore-notice.txt"
cd "$work/ffmpeg-9.0.2"
cp COPYING.LGPLv3 COPYING.GPLv3 LICENSE.md "$bin/licenses/"
unset CC CXX AR RANLIB CFLAGS CXXFLAGS CPPFLAGS LDFLAGS
./configure --target-os=mingw32 --arch=x86_64 --enable-cross-compile --cross-prefix="$cross" \
  --disable-autodetect --disable-everything --disable-network --disable-doc --disable-debug --disable-ffplay \
  --enable-version3 --enable-small --disable-shared --enable-static --pkg-config=pkg-config --pkg-config-flags=--static \
  --extra-cflags='-I../local/include -ffunction-sections -fdata-sections' \
  --extra-ldflags='-L../local/lib -static -static-libgcc -Wl,--gc-sections' --extra-libs='-lstdc++ -lm' \
  --enable-libmp3lame --enable-libvorbis --enable-libopencore-amrnb \
  --enable-protocol=file,pipe --enable-indev=lavfi \
  --enable-parser=aac,aac_latm,ac3,amr,dca,flac,mpegaudio,opus,vorbis,h264,hevc,mpeg4video,mjpeg,png \
  --enable-demuxer=aac,ac3,eac3,aiff,amr,ape,asf,avi,caf,dts,flac,flv,matroska,mov,mp3,mpegts,ogg,tta,w64,wav,wv \
  --enable-decoder=aac,aac_latm,ac3,eac3,alac,amrnb,amrwb,ape,dca,flac,mp1float,mp2float,mp3float,opus,tta,vorbis,wavpack,wmav1,wmav2,wmapro,wmalossless,wmavoice \
  --enable-decoder=pcm_s8,pcm_u8,pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_f32be,pcm_f64le,pcm_f64be,pcm_alaw,pcm_mulaw,adpcm_ima_wav,adpcm_ms \
  --enable-encoder=aac,libmp3lame,libvorbis,libopencore_amrnb,pcm_s16le \
  --enable-muxer=mp3,ipod,ogg,amr,wav,pcm_s16le,null \
  --enable-filter=afade,volume,alimiter,aresample,aformat,atrim,anull,sine,volumedetect
make -j"$jobs" ffmpeg.exe ffprobe.exe
for app in ffmpeg ffprobe; do
  "${cross}strip" -s -o "$bin/$app.exe" "$app.exe"
  "${cross}objdump" -p "$bin/$app.exe" | awk '/DLL Name:/ {print $3}' | tee "$src/$app-imports.txt"
  if grep -Eiq 'lib(gcc|winpthread|stdc\+\+|ogg|vorbis|mp3lame|opencore)' "$src/$app-imports.txt"; then exit 1; fi
done
cp config.h config_components.h ffbuild/config.mak "$src/"
"${cross}gcc" -v > "$src/toolchain.txt" 2>&1
