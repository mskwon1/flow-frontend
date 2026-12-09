// 소비처 트레인 브랜치의 @mskwon1/* 줄을 정확한 버전으로 올리는 PR 을 소비처·트레인마다 하나 두고, 자동 머지를 켠다.
// 판단은 실행 시점의 상태로만 한다. 소비처 clone·push·PR 은 BOT_TOKEN, 레지스트리와 frontend PR 조회는 이 레포의 GITHUB_TOKEN 을 쓴다.
// main 의 정의로만 실행된다(bump.yml 은 workflow_run·schedule·workflow_dispatch 로만 돈다).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCOPE, REPO, commitOf, ok, distTags, flushSummary, isAncestor, note, sameTarball, sh, trainSlug, trySh } from './lib.mjs';

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isFormal = (s) => /^\d+\.\d+\.\d+$/.test(s);
/** 0.0.0-<slug>-<sha7>. 접두어만 보면 bus-20261209 가 bus-20261209-x 트레인 버전을 받아 버린다. */
const isTrainPre = (s, slug) => new RegExp(`^0\\.0\\.0-${esc(slug)}-[0-9a-f]{7}$`).test(s);

/** 이 커밋이 clone 에 없으면(삭제된 PR 브랜치 등) sha 로 받아 온다. */
function ensureCommit(sha) {
  return ok(`git cat-file -e ${sha}^{commit}`) || trySh(`git fetch -q origin ${sha}`) !== null;
}

/** a 가 b 와 같거나 b 의 조상이면 true */
function sameOrAncestor(a, b) {
  return a === b || (ensureCommit(a) && ensureCommit(b) && isAncestor(a, b));
}

const prCache = new Map();
function frontendPr(n) {
  if (!prCache.has(n)) {
    const out = trySh(`gh api repos/${REPO}/pulls/${n} --jq '{merged_at, base: .base.ref, merge: .merge_commit_sha}'`);
    prCache.set(n, out ? JSON.parse(out) : null);
  }
  return prCache.get(n);
}

const realIo = { distTags, commitOf, sameOrAncestor, frontendPr };

/**
 * 한 의존성의 목표 값. null 이면 손대지 않는다. 목표는 언제나 정확한 버전이다(dist-tag 를 적지 않는다).
 * 대상: 같은 트레인 prerelease, 그 트레인에 머지된 PR 의 snapshot, 예전 설계의 트레인 tag 문자열.
 * 정식 번호·다른 트레인 prerelease·미머지 snapshot·그 밖의 문자열은 건드리지 않는다.
 */
export function decide(name, spec, train, slug, io = realIo) {
  const tags = io.distTags(name);
  const released = tags[`${slug}-release`];
  const latest = tags[slug];
  if (isTrainPre(spec, slug)) {
    if (released) return { target: released, formal: true, why: `${slug} 정식 publish(${slug}-release)` };
    if (!latest || latest === spec) return null;
    const cur = io.commitOf(name, spec);
    const next = io.commitOf(name, latest);
    if (!cur || !next) {
      note(`보류: ${name} ${spec} → ${latest} 의 gitHead 를 알 수 없음`);
      return null;
    }
    if (!io.sameOrAncestor(cur, next)) {
      note(`후퇴 방지: ${name} ${slug} tag(${latest}, ${next.slice(0, 7)})가 지금 값(${spec}, ${cur.slice(0, 7)})의 후손이 아님`);
      return null;
    }
    return { target: latest, formal: false, why: `${slug} 최신 prerelease` };
  }
  if (spec === slug) {
    if (released) return { target: released, formal: true, why: `${slug} 정식 publish(예전 설계의 tag 문자열)` };
    if (latest) return { target: latest, formal: false, why: `예전 설계의 tag 문자열을 정확한 prerelease 로` };
    return null;
  }
  const m = spec.match(/^0\.0\.0-pr(\d+)-[0-9a-f]{7}$/);
  if (m) {
    const pr = io.frontendPr(m[1]);
    if (!pr?.merged_at || pr.base !== train) {
      note(`알림: ${name} ${spec} 의 PR #${m[1]} 이 아직 frontend ${train} 에 머지되지 않음`);
      return null;
    }
    const relCommit = released ? io.commitOf(name, released) : null;
    if (relCommit && io.sameOrAncestor(pr.merge, relCommit)) {
      return { target: released, formal: true, why: `PR #${m[1]} 이 ${train} 에 머지됐고 ${slug} 정식에 들어감` };
    }
    const next = latest ? io.commitOf(name, latest) : null;
    if (!next || !io.sameOrAncestor(pr.merge, next)) {
      note(`대기: ${name} PR #${m[1]} 을 담은 ${slug} prerelease 가 아직 없음`);
      return null;
    }
    return { target: latest, formal: false, why: `PR #${m[1]} 이 ${train} 에 머지됨` };
  }
  return null;
}

/** from 에서 to 사이 frontend 트레인에 머지된 PR(정식이면 그 정식을 main 에 넣은 PR). 알 수 없으면 null. */
export function frontendPrsFor(name, from, x, train) {
  const to = commitOf(name, x.target);
  if (!to) return null;
  const pullsOf = (c, base) => {
    const out = trySh(`gh api repos/${REPO}/commits/${c}/pulls --jq '[.[] | select(.merged_at != null and .base.ref == "${base}") | .number]'`);
    return out ? JSON.parse(out) : [];
  };
  if (x.formal) return [...new Set(pullsOf(to, 'main'))];
  const fromC = /^0\.0\.0-/.test(from) ? commitOf(name, from) : null;
  if (!fromC || !ensureCommit(fromC) || !ensureCommit(to)) return null;
  const base = isAncestor(fromC, to) ? fromC : trySh(`git merge-base ${fromC} ${to}`);
  if (!base) return null;
  const commits = (trySh(`git rev-list --first-parent ${base}..${to}`) ?? '').split('\n').filter(Boolean);
  return [...new Set(commits.flatMap((c) => pullsOf(c, train)))].sort((a, b) => a - b);
}

/** 정식으로 바꾸는 줄: 소비처 트레인이 지금 쓰는 정확한 값(QA 가 본 버전)과 정식 tarball 을 비교한다. */
function distCompare(name, from, to) {
  if (!/^0\.0\.0-.+-[0-9a-f]{7}$/.test(from)) return '대상 없음';
  const same = sameTarball(name, from, to);
  return same === null ? '대상 없음' : same ? '같음' : '다름';
}

const CRED = '!f() { echo username=x-access-token; echo "password=$BOT_TOKEN"; }; f';

function main() {
  const BOT = process.env.BOT_TOKEN;
  if (!BOT) {
    note('BOT_TOKEN 이 없어 건너뜀');
    flushSummary('bump bot');
    return;
  }
  const botGh = (args) => sh(`gh ${args}`, { env: { ...process.env, GH_TOKEN: BOT } });
  const consumers = JSON.parse(fs.readFileSync('.github/package-consumers.json', 'utf8'));
  const failures = [];

  for (const c of consumers) {
    // 소비처가 쓰는 패키지 매니저와 정확히 같은 버전으로 lockfile 을 만든다. 버전이 다르면 lockfile 형식이 바뀌어 frozen install 이 깨진다.
    const pmm = /^(pnpm|npm)@\d+\.\d+\.\d+$/.exec(c.pm ?? '');
    if (!pmm) {
      failures.push(`${c.repo}: package-consumers.json 에 pm(정확한 버전)이 없음`);
      note(`실패: ${c.repo} 의 pm 이 없거나 정확한 버전이 아님(${c.pm ?? '없음'}). 건너뜀`);
      continue;
    }
    const lockCmd = pmm[1] === 'pnpm' ? `npx -y ${c.pm} install --lockfile-only` : `npx -y ${c.pm} install --package-lock-only`;
    const work = path.resolve(`../consumer-${c.repo.replace('/', '-')}`);
    fs.rmSync(work, { recursive: true, force: true });
    // 토큰을 명령줄·로그에 남기지 않으려고 credential helper 가 실행 시점에 환경 변수에서 읽게 한다.
    sh(`git -c 'credential.helper=${CRED}' clone -q https://github.com/${c.repo}.git ${work}`);
    sh(`git config credential.helper '${CRED}'`, { cwd: work });
    sh('git config user.name "bump-bot" && git config user.email "bump-bot@users.noreply.github.com"', { cwd: work });
    const trains = sh("git branch -r --format='%(refname:short)'", { cwd: work })
      .split('\n')
      .map((b) => b.replace(/^origin\//, ''))
      .filter((b) => trainSlug(b));
    for (const train of trains) {
      try {
        bumpTrain({ c, train, work, lockCmd, botGh });
      } catch (e) {
        const msg = String(e.message ?? e).split('\n')[0];
        failures.push(`${c.repo} ${train}: ${msg}`);
        note(`실패: ${c.repo} ${train}: ${msg}`);
      }
    }
  }
  flushSummary('bump bot');
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
}

function bumpTrain({ c, train, work, lockCmd, botGh }) {
  const slug = trainSlug(train);
  // 앞 트레인이 실패해 작업 사본이 더러워도 이 트레인 HEAD 에서 깨끗이 시작한다.
  sh(`git checkout -q -f -B work origin/${train}`, { cwd: work });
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
    // 트레인이 이미 목표 값을 가지게 되면(bot PR 이 머지됐거나 사람이 정식으로 되돌린 경우 등) 열린 bot PR 은 할 일이 없다.
    for (const p of prs.filter((x) => x.state === 'open')) {
      botGh(`pr close ${p.number} --repo ${c.repo} --comment "트레인 브랜치가 이미 바꿀 값을 가지고 있어 닫습니다."`);
      note(`${c.repo} ${train}: 할 일이 없어진 bot PR #${p.number} 을 닫음`);
    }
    note(`${c.repo} ${train}: 바꿀 것 없음`);
    return;
  }
  const title = `chore(bump): ${slug} ${changes.map((x) => `${x.name.replace(SCOPE, '')} ${x.target}`).join(', ')}`;
  if (prs.some((p) => p.state === 'closed' && !p.merged_at && p.title === title)) {
    note(`${c.repo} ${train}: 같은 목표로 닫힌 PR 이 있어 다시 열지 않음`);
    return;
  }
  for (const x of changes) json.dependencies[x.name] = x.target;
  fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
  sh(lockCmd, { cwd: path.join(work, c.dir) });
  sh(`git add -A && git commit -q -m "${title}"`, { cwd: work });

  for (const x of changes) {
    if (x.formal) x.compare = distCompare(x.name, x.from, x.target);
    x.prs = frontendPrsFor(x.name, x.from, x, train);
  }
  const manual = changes.filter((x) => x.formal && x.compare !== '같음');
  const body = [
    manual.length
      ? `**배포 담당 판단 필요**: 정식으로 바꾸는 줄 중 dist 비교가 "같음"이 아닌 것이 있어 자동 머지를 켜지 않는다.`
      : '검사가 통과하면 자동 머지된다.',
    '',
    '| 패키지 | from | to | 이유 | dist 비교(정식만) | frontend PR |',
    '| --- | --- | --- | --- | --- | --- |',
    ...changes.map((x) => `| \`${x.name}\` | \`${x.from}\` | \`${x.target}\` | ${x.why} | ${x.formal ? x.compare : '-'} | ${x.prs === null ? '확인 못 함' : x.prs.map((n) => `${REPO}#${n}`).join(' ') || '-'} |`),
    '',
    'dist 비교는 소비처 트레인이 지금 쓰는 정확한 prerelease 와 정식 tarball 을 비교한다. package.json 의 version·gitHead·ciCommit 과 같은 scope 의존성 범위 값은 뺀다.',
  ].join('\n');
  const bodyFile = path.join(os.tmpdir(), 'bot-body.md');
  fs.writeFileSync(bodyFile, body);

  // 매번 트레인 HEAD 에서 새로 만들어 덮어쓴다. bot 커밋에는 사람이 쌓은 내용이 없다.
  let number = prs.find((p) => p.state === 'open')?.number;
  const same = number && trySh(`git rev-parse -q --verify origin/${branch}`, { cwd: work }) && ok(`git diff --quiet origin/${branch} work`, { cwd: work });
  if (same) {
    botGh(`pr edit ${number} --repo ${c.repo} --body-file ${bodyFile}`);
    note(`${c.repo} ${train}: PR #${number} 이 이미 같은 내용이라 본문만 갱신`);
  } else {
    sh(`git push -q -f origin work:${branch}`, { cwd: work });
    if (number) {
      botGh(`pr edit ${number} --repo ${c.repo} --title "${title}" --body-file ${bodyFile}`);
      note(`${c.repo} ${train}: PR #${number} 갱신 — ${title}`);
    } else {
      const url = botGh(`pr create --repo ${c.repo} --base ${train} --head ${branch} --title "${title}" --body-file ${bodyFile}`);
      number = Number(url.trim().split('/').at(-1));
      note(`${c.repo} ${train}: PR 생성 ${url} — ${title}`);
    }
  }

  const autoOn = botGh(`pr view ${number} --repo ${c.repo} --json autoMergeRequest --jq '.autoMergeRequest != null'`) === 'true';
  if (!manual.length) {
    if (!autoOn) botGh(`pr merge ${number} --repo ${c.repo} --auto --squash`);
    note(`${c.repo} ${train}: PR #${number} 자동 머지 켬`);
    return;
  }
  if (autoOn) botGh(`pr merge ${number} --repo ${c.repo} --disable-auto`);
  const headSha = sh(`git rev-parse origin/${branch}`, { cwd: work }).slice(0, 12);
  const marker = `<!-- bump-manual:${headSha} -->`;
  const comments = botGh(`api --paginate repos/${c.repo}/issues/${number}/comments --jq '.[].body'`);
  if (!comments.includes(marker)) {
    const cfile = path.join(os.tmpdir(), 'bot-comment.md');
    fs.writeFileSync(cfile, [
      marker,
      '**배포 담당 판단 필요.** 정식 번호로 바꾸는데 dist 비교 결과가 "같음"이 아니어서 자동 머지를 켜지 않았다.',
      '',
      ...manual.map((x) => `- \`${x.name}\` \`${x.from}\` → \`${x.target}\`: ${x.compare}`),
    ].join('\n'));
    botGh(`pr comment ${number} --repo ${c.repo} --body-file ${cfile}`);
  }
  note(`${c.repo} ${train}: PR #${number} 자동 머지 끔(배포 담당 판단 필요: ${manual.map((x) => `${x.name.replace(SCOPE, '')} ${x.compare}`).join(', ')})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
