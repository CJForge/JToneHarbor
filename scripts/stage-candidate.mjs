import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
assert.equal(pkg.version, JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8')).version, 'Desktop version mismatch');
assert.equal(pkg.license, 'GPL-3.0-only');
const root = `out/JToneHarbor-${pkg.version}`;
const tools = resolve(process.env.JTONEHARBOR_FFMPEG_DIR || 'out/audio/resources');
const target = resolve(process.env.CARGO_TARGET_DIR || 'src-tauri/target');
assert.ok(!readdirSync(tools).some(name => /\.dll$/i.test(name)), 'Use only the standalone audio build, not a shared DLL build');
const files = new Map([['JToneHarbor.exe', join(target,'release/jtoneharbor.exe')]]);
for (const name of ['ffmpeg.exe','ffprobe.exe']) files.set(`resources/${name}`, join(tools,name));
for (const name of readdirSync(join(tools,'licenses'))) {
  assert.ok(/^(COPYING\.(L?GPLv3)|LICENSE\.md|(?:lame|lame-notice|opencore|opencore-notice|ogg|vorbis)\.txt)$/.test(name));
  files.set(`resources/licenses/${name}`, join(tools,'licenses',name));
}
assert.equal(files.size,12,'missing audio license');
for (const dep of ['react','react-dom','scheduler','@fontsource-variable/noto-sans-sc','@fontsource/ibm-plex-mono','wavesurfer.js','@tauri-apps/api','@tauri-apps/plugin-dialog']) {
  const dir=join('node_modules',dep);
  const notices=readdirSync(dir).filter(x=>/^LICENSE([.-]|$)/i.test(x));
  assert.ok(notices.length,dep);
  for(const name of notices) files.set(`resources/licenses/${dep.replace('/','-')}-${name}`,join(dir,name));
}
for (const file of ['LICENSE','NOTICE','third-party/RUST-NOTICES.txt','third-party/SDK-LICENSE.txt',
  'third-party/SDK-NOTICE.txt','third-party/option-ext-0.2.0.crate']) {
  assert.ok(statSync(file).size > 0, `Missing distribution material: ${file}`);
  files.set(file, file);
}
mkdirSync('out',{recursive:true});
mkdirSync(root);
mkdirSync(join(root,'third-party'));
mkdirSync(join(root,'resources/licenses'),{recursive:true});
let size=0;
const hashes=[];
for(const [name,from] of files){
  const dest=join(root,name);
  copyFileSync(from,dest);
  size+=statSync(dest).size;
  hashes.push(`${createHash('sha256').update(readFileSync(dest)).digest('hex')}  ${name}`);
}
const sums=hashes.join('\n')+'\n';
writeFileSync(join(root,'SHA256SUMS'),sums);
size+=Buffer.byteLength(sums);
console.log('Unpacked bytes:',size);
assert.ok(size<=50_000_000,'Candidate exceeds 50 MB unpacked; do not publish');
