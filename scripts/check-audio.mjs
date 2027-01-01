import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const bin = resolve(process.argv[2] || 'out/audio/resources');
const dir = mkdtempSync(join(tmpdir(), 'jtoneharbor-codecs-'));
const run = (name, ...args) => execFileSync(join(bin, `${name}.exe`), ['-v', 'error', ...args], { windowsHide: true });
const encode = (...args) => run('ffmpeg', '-nostdin', '-n', ...args);
const source = join(dir, '音频 test.wav');
try {
  encode('-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', source);
  for (const [ext, codec, fmt, expected] of [
    ['mp3', 'libmp3lame', 'mp3', 'mp3'], ['m4r', 'aac', 'ipod', 'aac'], ['m4a', 'aac', 'ipod', 'aac'],
    ['ogg', 'libvorbis', 'ogg', 'vorbis'], ['amr', 'libopencore_amrnb', 'amr', 'amr_nb'], ['wav', 'pcm_s16le', 'wav', 'pcm_s16le'],
  ]) {
    const narrow = ext === 'amr';
    const file = join(dir, `output.${ext}.part`);
    const rate = narrow ? 8000 : 44100, channels = narrow ? 1 : 2;
    const progress = encode('-progress', 'pipe:1', '-nostats', '-ss', '0.25', '-t', '2', '-i', source,
      '-map', '0:a:0', '-af', 'afade=t=in:d=0.2,afade=t=out:st=1.5:d=0.5,volume=4dB,alimiter=limit=0.98:level=false',
      '-c:a', codec, '-ar', String(rate), '-ac', String(channels), ...(ext==='wav' ? [] : ['-b:a', narrow?'12.2k':'160k']), '-f', fmt, file);
    assert.match(progress.toString(), /progress=end/);
    const meta = JSON.parse(run('ffprobe', '-show_streams', '-show_format', '-of', 'json', file)).streams[0];
    assert.deepEqual([meta.codec_name, +meta.sample_rate, meta.channels], [expected, rate, channels]);
    if (narrow) {
      const frames = JSON.parse(run('ffprobe', '-show_entries', 'packet=pts_time,size', '-of', 'json', file)).packets;
      assert.ok(frames.length >= 100 && frames.every((p,i) => +p.size === 32 && Math.abs(+p.pts_time-i*.02)<.001), 'AMR framing or timestamps');
    }
    const pcm = run('ffmpeg', '-i', file, '-c:a', 'pcm_s16le', '-f', 's16le', '-');
    const seconds = pcm.length / (2 * channels * rate);
    assert.ok(Math.abs(seconds - 2) < 0.08 && pcm.some(v => v !== 0), ext);
    console.log(ext, statSync(file).size, seconds.toFixed(3));
  }
  if (process.env.JTONEHARBOR_TEST_VIDEO) {
    const pcm = run('ffmpeg', '-i', process.env.JTONEHARBOR_TEST_VIDEO, '-map', '0:a:0', '-vn', '-t', '0.5', '-ar', '44100', '-ac', '2', '-f', 's16le', '-');
    assert.ok(pcm.length > 80000 && pcm.some(v => v !== 0));
    console.log('MP4 audio extraction passed');
  }
} finally {
  // Only the brand-new private fixture directory for this run.
  rmSync(dir, {recursive:true});
}
