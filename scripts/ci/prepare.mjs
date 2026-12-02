// 무엇을 어떤 버전으로 낼지 정하고, 작업 사본의 version 을 맞춰 빌드·pack 한다.
// 사용: node prepare.mjs snapshot|train|release
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  bumpPatch, changed, cmpSemver, commitOf, distTags, flushSummary, isAncestor, listPackages, maxFormal,
  note, ok, pack, parseSemver, publishTimes, REPO, setVersions, sh, trainSlug, trySh, versions,
} from './lib.mjs';

const kind = process.argv[2];
const OUT = 'out';
const head = sh('git rev-parse HEAD');
const sha7 = head.slice(0, 7);
const pkgs = listPackages();
const plan = [];
const meta = { kind, head };
const others = {};

if (kind === 'snapshot') {
  const n = process.env.PR_NUMBER;
  const mb = sh(`git merge-base ${process.env.BASE_SHA} ${head}`);
  meta.pr = n;
  for (const p of pkgs) {
    if (changed(mb, head, p.dir)) plan.push({ name: p.name, short: p.short, dir: p.dir, version: `0.0.0-pr${n}-${sha7}`, tag: `pr-${n}` });
    else note(`${p.name}: PR 에서 바뀌지 않음`);
  }
}

/** base..head 에 트레인 브랜치로 머지된 PR 중 dir 아래 파일을 바꾼 PR 번호. merge·squash·rebase 모두 PR API 로 찾는다. */
function trainPrsIn(base, branch, dir) {
  const commits = (trySh(`git rev-list --first-parent ${base}..${head}`) ?? '').split('\n').filter(Boolean);
  const touched = new Map();
  for (const c of commits) {
    const out = trySh(`gh api repos/${REPO}/commits/${c}/pulls --jq '[.[] | select(.merged_at != null and .base.ref == "${branch}") | .number]'`);
    for (const n of out ? JSON.parse(out) : []) {
      if (touched.has(n)) continue;
      const files = trySh(`gh api --paginate repos/${REPO}/pulls/${n}/files --jq '.[].filename'`) ?? '';
      touched.set(n, files.split('\n').some((f) => f.startsWith(`${dir}/`)));
    }
  }
  return [...touched].filter(([, t]) => t).map(([n]) => n).sort((a, b) => a - b);
}

if (kind === 'train') {
  const branch = process.env.BRANCH;
  const slug = trainSlug(branch);
  if (!slug) throw new Error(`트레인 브랜치 이름이 아니다: ${branch}`);
  meta.branch = branch;
  meta.slug = slug;
  const mainBase = sh(`git merge-base origin/main ${head}`);
  for (const p of pkgs) {
    // 상태 기준: 이번 push 의 diff 가 아니라, 지금 tag 가 가리키는 버전의 커밋부터 HEAD 까지를 본다.
    const cur = distTags(p.name)[slug];
    const curCommit = cur ? commitOf(p.name, cur) : null;
    let base = mainBase;
    let why = `main 과의 merge-base ${mainBase.slice(0, 7)}`;
    if (curCommit && isAncestor(curCommit, head)) {
      base = curCommit;
      why = `현재 ${slug} = ${cur} (${curCommit.slice(0, 7)})`;
    }
    if (changed(base, head, p.dir)) {
      const prs = trainPrsIn(base, branch, p.dir);
      plan.push({ name: p.name, short: p.short, dir: p.dir, version: `0.0.0-${slug}-${sha7}`, tag: slug, prs });
      note(`${p.name}: 바뀜, 기준 ${why}, 이번에 들어간 PR: ${prs.map((n) => `#${n}`).join(', ') || '없음'}`);
    } else {
      note(`${p.name}: 바뀌지 않음, 기준 ${why}`);
      // 이 트레인에 prerelease 가 있으면 함께 publish 하는 패키지의 peer 가 정식 latest 가 아니라 그것을 가리키게 한다.
      if (base === curCommit) others[p.name] = cur;
    }
  }
}

const prOfCommit = new Map();
/** 이 커밋을 main 에 넣은 PR. merge commit·squash·rebase 어느 방식이든 API 가 찾아 준다. */
function mainPrOf(sha) {
  if (!prOfCommit.has(sha)) {
    const out = trySh(`gh api repos/${REPO}/commits/${sha}/pulls --jq '[.[] | select(.merged_at != null and .base.ref == "main") | {number, head: .head.ref, headSha: .head.sha}]'`);
    prOfCommit.set(sha, out ? (JSON.parse(out)[0] ?? null) : null);
  }
  return prOfCommit.get(sha);
}

/** from..to 의 first-parent 커밋을 PR 로 묶어, 이 패키지 경로를 바꾼 트레인 PR 을 돌려준다. */
function trainsIn(from, to, dir) {
  const commits = (trySh(`git rev-list --first-parent --reverse ${from}..${to}`) ?? '').split('\n').filter(Boolean);
  const groups = new Map();
  for (const c of commits) {
    const pr = mainPrOf(c);
    let branch = pr?.head;
    let trainHead = pr?.headSha;
    if (!pr) {
      // API 로 못 찾으면 merge commit 제목으로 찾는다.
      const m = sh(`git log -1 --format=%s ${c}`).match(/from [^/\s]+\/(\S+)/);
      if (!m || !ok(`git rev-parse -q --verify ${c}^2`)) continue;
      branch = m[1];
      trainHead = sh(`git rev-parse ${c}^2`);
    }
    if (!trainSlug(branch)) continue;
    const key = pr ? `pr${pr.number}` : c;
    const g = groups.get(key) ?? { branch, slug: trainSlug(branch), trainHead, first: c, via: pr ? `PR #${pr.number}` : '커밋 제목' };
    g.last = c;
    groups.set(key, g);
    // squash·rebase 면 트레인 HEAD 커밋이 main 에 없으므로 PR ref 로 받아 둔다.
    if (pr && !ok(`git cat-file -e ${trainHead}^{commit}`)) trySh(`git fetch -q origin refs/pull/${pr.number}/head`);
  }
  return [...groups.values()]
    .filter((g) => changed(`${g.first}^1`, g.last, dir))
    .map(({ branch, slug, trainHead, via }) => ({ branch, slug, trainHead, via }));
}

if (kind === 'release') {
  const headTags = (trySh('git tag --points-at HEAD') ?? '').split('\n').filter(Boolean);
  for (const p of pkgs) {
    const gitTags = (trySh(`git tag --list '${p.short}@*' --merged HEAD`) ?? '')
      .split('\n')
      .filter(Boolean)
      .filter((t) => parseSemver(t.split('@')[1]))
      .sort((a, b) => cmpSemver(a.split('@')[1], b.split('@')[1]));
    const last = gitTags.at(-1);
    if (!last) {
      plan.push({ name: p.name, short: p.short, dir: p.dir, version: p.json.version, tag: 'latest', bootstrap: true });
      note(`${p.name}: 정식 tag 없음, 레포 version ${p.json.version} 으로 첫 publish`);
      continue;
    }
    if (headTags.some((t) => t.startsWith(`${p.short}@`))) {
      note(`${p.name}: HEAD 에 이미 정식 tag 가 있어 다시 내지 않음`);
      continue;
    }
    const lastCommit = sh(`git rev-list -n1 ${last}`);
    if (!changed(lastCommit, head, p.dir)) {
      note(`${p.name}: ${last} 이후 바뀌지 않음`);
      continue;
    }
    const top = maxFormal([...versions(p.name), last.split('@')[1]]);
    const next = bumpPatch(top);
    // 이 범위에 머지된 트레인을 모두 찾는다(push 이벤트 하나가 아니라 범위로 판단).
    const trains = trainsIn(lastCommit, head, p.dir);
    plan.push({ name: p.name, short: p.short, dir: p.dir, version: next, tag: 'latest', lastTag: last, trains });
    note(`${p.name}: ${last} 이후 바뀜 → ${next}, 범위 안 트레인: ${trains.map((t) => `${t.slug}(${t.via})`).join(', ') || '없음'}`);
  }
}

setVersions(plan, head, others);
fs.rmSync(OUT, { recursive: true, force: true });
for (const item of plan) {
  sh(`pnpm --filter ${item.name} run build`);
  item.tgz = pack(item, OUT);
  item.commit = head;
}

// 정식이면 트레인 prerelease 와 dist 를 비교한다.
if (kind === 'release') {
  for (const item of plan.filter((x) => x.trains?.length)) {
    const times = publishTimes(item.name);
    const all = versions(item.name);
    for (const t of item.trains) {
      const cands = all
        .filter((v) => v.startsWith(`0.0.0-${t.slug}-`))
        .map((v) => ({ v, c: commitOf(item.name, v), at: times[v] ?? '' }))
        .filter((x) => x.c);
      let pick = cands.find((x) => x.c === t.trainHead);
      let rule = 'gitHead 가 트레인 HEAD 와 같음';
      if (!pick) {
        pick = cands
          .filter((x) => isAncestor(x.c, t.trainHead) && !changed(x.c, t.trainHead, item.dir))
          .sort((a, b) => a.at.localeCompare(b.at))
          .at(-1);
        rule = '이후 패키지 경로가 바뀌지 않은 마지막 prerelease';
      }
      if (!pick) {
        note(`dist 비교 ${item.name} vs ${t.slug}: 비교 대상 없음`);
        continue;
      }
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cmp-'));
      sh(`npm pack ${item.name}@${pick.v} --pack-destination ${tmp}`);
      const tgz = fs.readdirSync(tmp).find((f) => f.endsWith('.tgz'));
      sh(`tar xzf ${tgz}`, { cwd: tmp });
      const same = ok(`diff -r ${path.join(tmp, 'package/dist')} ${path.join(item.dir, 'dist')}`);
      t.compare = { with: pick.v, rule, same };
      note(`dist 비교 ${item.name}@${item.version} vs ${pick.v} (${rule}): ${same ? '같음' : '다름'}`);
    }
  }
}

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'plan.json'), JSON.stringify({ meta, plan }, null, 2));
note(`plan: ${plan.map((x) => `${x.name}@${x.version}`).join(', ') || '없음'}`);
flushSummary(`prepare ${kind}`);
