import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const paths = [[homedir(), '/home/build'], [resolve(root), '/src/jtoneharbor']];
if (process.env.CARGO_HOME) paths.push([resolve(process.env.CARGO_HOME), '/cargo']);
const flags = paths.flatMap(([p, alias]) => [p, p.replaceAll('\\', '/'), p[0].toLowerCase() + p.slice(1)]
  .map(src => `--remap-path-prefix=${src}=${alias}`));
const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') };
const options = { cwd: root, env, stdio: 'inherit' };
const args = ['--release', '--locked', '--manifest-path', 'src-tauri/Cargo.toml'];
execFileSync('cargo', ['test', '--lib', ...args], options);
execFileSync('cargo', ['build', '--bin', 'jtoneharbor', '--features', 'custom-protocol', ...args], options);
const bytes = readFileSync(resolve(root, env.CARGO_TARGET_DIR || 'src-tauri/target', 'release/jtoneharbor.exe'));
for (const [src] of paths) {
  for (const path of [src, src.replaceAll('\\', '/'), src.slice(1)]) {
    if (path.length > 3 && ['utf8', 'utf16le'].some(enc => bytes.includes(Buffer.from(path, enc)))) {
      throw new Error('Local build path embedded in executable');
    }
  }
}
console.log('JToneHarbor: local build path check passed, bytes:', bytes.length);
