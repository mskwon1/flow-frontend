// 트레인 prerelease 를 publish 한 뒤, 그 트레인 tag 를 적은 소비처의 열린 트레인 PR 검사를 다시 돌린다.
// 소비처 PR 검사는 소비처 레포 이벤트로만 돌아 frontend publish 를 모른다. 소비처 조회·재실행은 BOT_TOKEN 을 쓴다.
import fs from 'node:fs';
import { flushSummary, note, sh, trainSlug, trySh } from './lib.mjs';

const BOT = process.env.BOT_TOKEN;
const branch = process.env.BRANCH;
const slug = trainSlug(branch);
const published = JSON.parse(process.env.PUBLISHED || '[]');
const WORKFLOW = 'train-pr-check.yml';

function botGh(args) {
  return trySh(`gh ${args}`, { env: { ...process.env, GH_TOKEN: BOT } });
}

if (!BOT || !slug || !published.length) {
  note(`건너뜀: ${!BOT ? 'BOT_TOKEN 없음' : !slug ? '트레인 브랜치 아님' : 'publish 한 패키지 없음'}`);
} else {
  const consumers = JSON.parse(fs.readFileSync('.github/package-consumers.json', 'utf8'));
  for (const c of consumers) {
    const prs = JSON.parse(botGh(`pr list -R ${c.repo} --base ${branch} --state open --json number,headRefOid`) ?? '[]');
    for (const pr of prs) {
      const raw = botGh(`api repos/${c.repo}/contents/${c.dir === '.' ? '' : `${c.dir}/`}package.json?ref=${pr.headRefOid} --jq .content`);
      const deps = raw ? JSON.parse(Buffer.from(raw, 'base64').toString('utf8')).dependencies ?? {} : {};
      const uses = published.filter((n) => deps[n] === slug);
      if (!uses.length) {
        note(`${c.repo}#${pr.number}: ${slug} 을 적은 패키지 없음`);
        continue;
      }
      const run = JSON.parse(botGh(`run list -R ${c.repo} -w ${WORKFLOW} --commit ${pr.headRefOid} --limit 1 --json databaseId,status`) ?? '[]')[0];
      if (!run) {
        note(`${c.repo}#${pr.number}: ${WORKFLOW} 실행 기록 없음`);
      } else if (run.status !== 'completed') {
        note(`${c.repo}#${pr.number}: 검사 진행 중(run ${run.databaseId}), 그 실행이 끝난 뒤 다시 돌리지 않음`);
      } else if (botGh(`run rerun ${run.databaseId} -R ${c.repo}`) === null) {
        note(`${c.repo}#${pr.number}: 재실행 실패(run ${run.databaseId}). BOT_TOKEN 에 Actions 쓰기 권한이 있는지 확인`);
      } else {
        note(`${c.repo}#${pr.number}: ${uses.join(', ')} 새 prerelease 로 검사 재실행(run ${run.databaseId})`);
      }
    }
  }
}
flushSummary('소비처 트레인 PR 재검사');
