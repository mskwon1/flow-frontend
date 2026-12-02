// 소비처 트레인 브랜치의 @mskwon1/* 버전을 보고 교체 PR 을 연다. 판단은 실행 시점의 상태로만 한다.
// 소비처 push·PR 은 BOT_TOKEN, 레지스트리와 frontend PR 조회는 이 레포의 GITHUB_TOKEN 을 쓴다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SCOPE, REPO, commitOf, ok, distTags, flushSummary, isAncestor, note, publishTimes, sh, trainSlug, trySh, versions } from './lib.mjs';

const BOT = process.env.BOT_TOKEN;
if (!BOT) {
  note('BOT_TOKEN 이 없어 건너뜀');
  flushSummary('bump bot');
  process.exit(0);
}
const consumers = JSON.parse(fs.readFileSync('.github/package-consumers.json', 'utf8'));
const prCache = new Map();

function frontendPr(n) {
  if (!prCache.has(n)) {
    const out = trySh(`gh api repos/${REPO}/pulls/${n} --jq '{merged_at, base: .base.ref, merge: .merge_commit_sha}'`);
    prCache.set(n, out ? JSON.parse(out) : null);
  }
  return prCache.get(n);
}

function botGh(args) {
  return sh(`gh ${args}`, { env: { ...process.env, GH_TOKEN: BOT } });
}

/** 한 의존성에 대해 바꿀 값을 정한다. null 이면 손대지 않는다. */
function decide(name, spec, train, slug) {
  const tags = distTags(name);
  const released = tags[`${slug}-release`];
  const isPre = spec.startsWith('0.0.0-');
  if (released && (isPre || spec === slug)) {
    return { target: released, why: `${slug} 정식 ${released}`, level: '필수' };
  }
  const m = spec.match(/^0\.0\.0-pr(\d+)-/);
  if (m) {
    const pr = frontendPr(m[1]);
    if (!pr?.merged_at || pr.base !== train) {
      note(`알림: ${name} ${spec} 의 PR #${m[1]} 이 아직 frontend ${train} 에 머지되지 않음`);
      return null;
    }
    const times = publishTimes(name);
    const cands = versions(name)
      .filter((v) => v.startsWith(`0.0.0-${slug}-`))
      .map((v) => ({ v, c: commitOf(name, v), at: times[v] ?? '' }))
      .filter((x) => x.c && isAncestor(pr.merge, x.c))
      .sort((a, b) => a.at.localeCompare(b.at));
    if (!cands.length) {
      note(`대기: ${name} PR #${m[1]} 을 담은 ${slug} prerelease 가 아직 없음`);
      return null;
    }
    return { target: slug, why: `PR #${m[1]} 이 ${train} 에 머지됨`, level: '필수' };
  }
  return null;
}

for (const c of consumers) {
  const work = path.resolve(`../consumer-${c.repo.replace('/', '-')}`);
  fs.rmSync(work, { recursive: true, force: true });
  sh(`git clone -q https://x-access-token:${BOT}@github.com/${c.repo}.git ${work}`);
  sh('git config user.name "bump-bot" && git config user.email "bump-bot@users.noreply.github.com"', { cwd: work });
  const trains = sh("git branch -r --format='%(refname:short)'", { cwd: work })
    .split('\n')
    .map((b) => b.replace(/^origin\//, ''))
    .filter((b) => trainSlug(b));
  for (const train of trains) {
    const slug = trainSlug(train);
    sh(`git checkout -q -B work origin/${train}`, { cwd: work });
    const file = path.join(work, c.dir, 'package.json');
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    const changes = [];
    for (const [name, spec] of Object.entries(json.dependencies ?? {})) {
      if (!name.startsWith(SCOPE)) continue;
      const d = decide(name, spec, train, slug);
      if (d) changes.push({ name, from: spec, ...d });
    }
    const branch = `bot/bump-${slug}`;
    const prs = JSON.parse(botGh(`api "repos/${c.repo}/pulls?state=all&head=${c.repo.split('/')[0]}:${branch}" --jq '[.[] | {number, state, title, merged_at}]'`));
    if (!changes.length) {
      // 트레인이 이미 목표 값을 가지게 되면(사람이 충돌을 풀며 맞춘 경우 등) 열린 bot PR 은 할 일이 없다.
      for (const p of prs.filter((x) => x.state === 'open')) {
        botGh(`pr close ${p.number} --repo ${c.repo} --comment "트레인 브랜치가 이미 바꿀 값을 가지고 있어 닫습니다."`);
        note(`${c.repo} ${train}: 할 일이 없어진 bot PR #${p.number} 을 닫음`);
      }
      note(`${c.repo} ${train}: 바꿀 것 없음`);
      continue;
    }
    const title = `chore(bump): ${slug} ${changes.map((x) => `${x.name.replace(SCOPE, '')} ${x.target}`).join(', ')}`;
    if (prs.some((p) => p.state === 'closed' && !p.merged_at && p.title === title)) {
      note(`${c.repo} ${train}: 같은 목표로 닫힌 PR 이 있어 다시 열지 않음`);
      continue;
    }
    for (const x of changes) json.dependencies[x.name] = x.target;
    fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
    // 소비처가 쓰는 pnpm 버전으로 lockfile 을 만든다. 버전이 다르면 lockfile 형식이 바뀐다.
    const pm = json.packageManager ?? 'pnpm@10.17.1';
    sh(`npx -y ${pm} install --lockfile-only`, { cwd: path.join(work, c.dir) });
    sh(`git add -A && git commit -q -m "${title}"`, { cwd: work });
    // 매번 트레인 HEAD 에서 새로 만들어 덮어쓴다. bot 커밋에는 사람이 쌓은 내용이 없다.
    const open0 = prs.find((p) => p.state === 'open');
    if (open0 && trySh(`git rev-parse -q --verify origin/${branch}`, { cwd: work }) && ok(`git diff --quiet origin/${branch} work`, { cwd: work })) {
      note(`${c.repo} ${train}: PR #${open0.number} 이 이미 같은 내용이라 그대로 둠`);
      continue;
    }
    sh(`git push -q -f origin work:${branch}`, { cwd: work });
    const body = changes.map((x) => `- [${x.level}] \`${x.name}\`: \`${x.from}\` → \`${x.target}\` (${x.why})`).join('\n');
    const bodyFile = path.join(os.tmpdir(), 'bot-body.md');
    fs.writeFileSync(bodyFile, body);
    const open = prs.find((p) => p.state === 'open');
    if (open) {
      botGh(`pr edit ${open.number} --repo ${c.repo} --title "${title}" --body-file ${bodyFile}`);
      note(`${c.repo} ${train}: PR #${open.number} 갱신 — ${title}`);
    } else {
      const url = botGh(`pr create --repo ${c.repo} --base ${train} --head ${branch} --title "${title}" --body-file ${bodyFile}`);
      note(`${c.repo} ${train}: PR 생성 ${url} — ${title}`);
    }
  }
}
flushSummary('bump bot');
