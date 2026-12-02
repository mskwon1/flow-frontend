// prepare 가 만든 out/plan.json 의 tarball 을 publish 한다. PR 코드는 실행하지 않는다.
// 사용: node publish.mjs snapshot|train|release
import fs from 'node:fs';
import path from 'node:path';
import { commitOf, distTags, flushSummary, isAncestor, note, publishTarball, sh, trySh } from './lib.mjs';

const kind = process.argv[2];
const OUT = 'out';
const planFile = path.join(OUT, 'plan.json');
if (!fs.existsSync(planFile)) {
  note('plan 없음');
  process.exit(0);
}
const { meta, plan } = JSON.parse(fs.readFileSync(planFile, 'utf8'));
const published = [];

for (const item of plan) {
  if (kind === 'train') {
    // 늦게 끝난 옛 실행이 tag 를 되돌리지 못하게: 지금 tag 의 커밋이 내 커밋의 조상일 때만 옮긴다.
    const cur = distTags(item.name)[item.tag];
    const curCommit = cur ? commitOf(item.name, cur) : null;
    if (curCommit && curCommit !== item.commit && !isAncestor(curCommit, item.commit)) {
      note(`${item.name}: tag ${item.tag} 이 이미 더 새 커밋(${cur})을 가리켜 publish 하지 않음`);
      continue;
    }
  }
  const r = publishTarball(path.join(OUT, item.tgz), item.tag);
  note(`${item.name}@${item.version} --tag ${item.tag}: ${r === 'exists' ? '이미 있음(성공으로 봄)' : 'publish'}`);
  published.push(item);

  if (kind === 'release') {
    const tag = `${item.short}@${item.version}`;
    if (!trySh(`git rev-parse -q --verify refs/tags/${tag}`)) {
      sh(`git tag ${tag} ${item.commit}`);
      sh(`git push origin ${tag}`);
    }
    for (const t of item.trains ?? []) {
      sh(`npm dist-tag add ${item.name}@${item.version} ${t.slug}-release`);
      note(`대응 기록: ${t.slug} → ${item.name}@${item.version} (dist-tag ${t.slug}-release)`);
    }
  }
}

if (kind === 'snapshot' && published.length) {
  const body = [
    `snapshot publish (${meta.head.slice(0, 7)})`,
    '',
    '```',
    ...published.map((x) => `"${x.name}": "${x.version}"`),
    '```',
  ].join('\n');
  fs.writeFileSync(path.join(OUT, 'comment.md'), body);
  sh(`gh pr comment ${meta.pr} --repo ${process.env.GITHUB_REPOSITORY} --body-file ${path.join(OUT, 'comment.md')}`);
}

if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `published=${published.length}\n`);
flushSummary(`publish ${kind}`);
