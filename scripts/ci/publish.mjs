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

if (kind === 'train' && published.length) {
  // 내 변경이 들어간 정확한 prerelease 를 작업자가 자기 PR 에서 알 수 있게 한다.
  const byPr = new Map();
  for (const item of published) for (const n of item.prs ?? []) byPr.set(n, [...(byPr.get(n) ?? []), item]);
  for (const [n, items] of byPr) {
    const marker = `<!-- train-publish:${meta.head} -->`;
    const bodies = trySh(`gh api --paginate repos/${process.env.GITHUB_REPOSITORY}/issues/${n}/comments --jq '.[].body'`) ?? '';
    if (bodies.includes(marker)) continue;
    const body = [
      marker,
      `이 PR 이 들어간 트레인 prerelease 가 나왔다(\`${meta.branch}\` ${meta.head.slice(0, 7)}).`,
      '',
      '| 패키지 | 정확한 버전 | 소비처 package.json |',
      '| --- | --- | --- |',
      ...items.map((x) => `| ${x.name} | \`${x.version}\` | \`"${x.name}": "${x.version}"\` |`),
      '',
      `- 소비처 \`${meta.branch}\` 가 이 패키지를 이미 트레인 prerelease 로 쓰고 있으면: bot 이 이 정확한 버전으로 PR 을 열고, 검사가 통과하면 자동 머지한다. 소비처 feature 는 그 뒤 트레인을 merge 한다.`,
      `- 아직 정식 번호로 쓰고 있으면(이 트레인에서 처음 쓰면): 소비처 PR 에 위 정확한 버전을 직접 적고 lockfile 을 \`--lockfile-only\` 로 다시 만들어 채택한다. 그 뒤로는 bot 이 따라 올린다.`,
    ].join('\n');
    fs.writeFileSync(path.join(OUT, `comment-${n}.md`), body);
    sh(`gh pr comment ${n} --repo ${process.env.GITHUB_REPOSITORY} --body-file ${path.join(OUT, `comment-${n}.md`)}`);
    note(`PR #${n} 에 알림: ${items.map((x) => x.version).join(', ')}`);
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

if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `published=${published.length}\nnames=${JSON.stringify(published.map((x) => x.name))}\n`);
flushSummary(`publish ${kind}`);
