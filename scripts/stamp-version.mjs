// 대시보드 파일 주소에 내용 기준 버전(?v=…)을 붙인다.
// GitHub Pages 는 파일을 10분 동안 휴대폰에 저장해 두게 해서, 배포 직후 새 파일과 옛 파일이 섞일 수 있다.
// 주소가 내용과 함께 바뀌면 index.html 이 새로 받아지는 순간 나머지도 모두 새 파일로 받는다.
//   node scripts/stamp-version.mjs          버전을 새로 붙인다
//   node scripts/stamp-version.mjs --check  버전이 내용과 맞지 않으면 실패한다(테스트가 부른다)
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DOCS = fileURLToPath(new URL('../docs/', import.meta.url));
const STAMP = /\?v=[0-9a-f]+/g;
const files = readdirSync(DOCS).filter((f) => /\.(js|css|html)$/.test(f)).sort();
const read = (f) => readFileSync(join(DOCS, f), 'utf8');

const hash = createHash('sha256');
for (const f of files) hash.update(`${f}\n${read(f).replace(STAMP, '')}\n`);
const version = hash.digest('hex').slice(0, 10);

// index.html 의 스타일·스크립트와 모듈 사이의 './이름.js' 불러오기에 버전을 붙인다.
function stamped(f, text) {
  if (f === 'index.html') {
    return text.replace(/(href="styles\.css|src="app\.js)(\?v=[0-9a-f]+)?"/g, `$1?v=${version}"`);
  }
  if (f.endsWith('.js')) {
    return text.replace(/(from '\.\/[\w-]+\.js)(\?v=[0-9a-f]+)?'/g, `$1?v=${version}'`);
  }
  return text;
}

const stale = files.filter((f) => stamped(f, read(f)) !== read(f));
if (process.argv.includes('--check')) {
  if (stale.length) {
    console.error(`버전이 내용과 맞지 않음(${stale.join(', ')}): node scripts/stamp-version.mjs 를 실행해 주세요`);
    process.exit(1);
  }
} else {
  for (const f of stale) writeFileSync(join(DOCS, f), stamped(f, read(f)));
  console.log(`버전 ${version}${stale.length ? `: ${stale.join(', ')} 갱신` : ' (변경 없음)'}`);
}
