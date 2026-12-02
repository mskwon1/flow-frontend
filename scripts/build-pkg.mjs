// src 를 dist 로 복사하고 src/features/*.js 를 index 에서 다시 내보낸다.
// 기능마다 파일을 따로 두어 PR 끼리 같은 줄을 고치지 않게 한다. 결과는 결정적이다.
import fs from 'node:fs';
fs.rmSync('dist', { recursive: true, force: true });
fs.cpSync('src', 'dist', { recursive: true });
const features = fs.existsSync('src/features') ? fs.readdirSync('src/features').filter((f) => f.endsWith('.js')).sort() : [];
if (features.length) {
  fs.appendFileSync('dist/index.js', features.map((f) => `export * from './features/${f}';\n`).join(''));
}
