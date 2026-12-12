import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/stamp-version.mjs', import.meta.url));

test('대시보드 파일 주소의 버전이 지금 내용과 맞는다', () => {
  const run = spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});

test('index.html 과 모듈 불러오기에 같은 버전이 붙어 있다', () => {
  const html = readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const version = html.match(/src="app\.js\?v=([0-9a-f]+)"/)?.[1];
  assert.ok(version, 'app.js 에 버전이 붙어 있음');
  assert.match(html, new RegExp(`href="styles\\.css\\?v=${version}"`));
  for (const name of ['config', 'metrics', 'chart']) assert.match(app, new RegExp(`from '\\./${name}\\.js\\?v=${version}'`));
});
