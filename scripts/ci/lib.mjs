import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SCOPE = '@mskwon1/';
export const REPO = process.env.GITHUB_REPOSITORY ?? 'mskwon1/flow-frontend';

export function sh(cmd, opts = {}) {
  return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}

export function trySh(cmd, opts = {}) {
  try {
    return sh(cmd, opts);
  } catch {
    return null;
  }
}

export function ok(cmd, opts = {}) {
  try {
    execSync(cmd, { stdio: 'ignore', ...opts });
    return true;
  } catch {
    return false;
  }
}

const summaryLines = [];
export function note(line) {
  console.log(line);
  summaryLines.push(line);
}
export function flushSummary(title) {
  if (process.env.GITHUB_STEP_SUMMARY && summaryLines.length) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${title}\n\n${summaryLines.map((l) => `- ${l}`).join('\n')}\n\n`);
  }
}

export function listPackages(root = process.cwd()) {
  const dir = path.join(root, 'packages');
  return fs
    .readdirSync(dir)
    .filter((d) => fs.existsSync(path.join(dir, d, 'package.json')))
    .map((d) => {
      const file = path.join(dir, d, 'package.json');
      const json = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { short: d, name: json.name, dir: path.join('packages', d), file, json };
    })
    .filter((p) => !p.json.private);
}

/** bus/2026.12.09 → bus-20261209, amb/2026.11.24-workflow-ai → amb-20261124-workflow-ai */
export function trainSlug(branch) {
  const m = branch.match(/^(bus|taxi|amb|late-taxi)\/(\d{4})\.(\d{2})\.(\d{2})(?:-(.+))?$/);
  if (!m) return null;
  const suffix = m[5] ? `-${m[5].replace(/[^a-zA-Z0-9-]/g, '-')}` : '';
  return `${m[1]}-${m[2]}${m[3]}${m[4]}${suffix}`;
}

export function view(spec, field = '') {
  const out = trySh(`npm view ${spec} ${field} --json`);
  if (!out) return null;
  try {
    return JSON.parse(out);
  } catch {
    return out;
  }
}

export function distTags(name) {
  return view(name, 'dist-tags') ?? {};
}

export function versions(name) {
  const v = view(name, 'versions');
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

export function publishTimes(name) {
  return view(name, 'time') ?? {};
}

/** 게시본에 남긴 커밋. gitHead 가 없으면 ciCommit 을 본다 */
export function commitOf(name, version) {
  const m = view(`${name}@${version}`);
  if (!m || typeof m !== 'object') return null;
  return m.gitHead ?? m.ciCommit ?? null;
}

export function isAncestor(a, b) {
  return ok(`git merge-base --is-ancestor ${a} ${b}`);
}

export function changed(base, head, dir) {
  return !ok(`git diff --quiet ${base} ${head} -- ${dir}`);
}

export function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  return m ? m.slice(1).map(Number) : null;
}

export function cmpSemver(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

export function maxFormal(list) {
  return list.filter(parseSemver).sort(cmpSemver).at(-1) ?? null;
}

export function bumpPatch(v) {
  const [a, b, c] = parseSemver(v);
  return `${a}.${b}.${c + 1}`;
}

/**
 * publish 직전 작업 사본의 version 을 맞춘다. 레포의 workspace:* 는 그대로 두고,
 * pnpm pack 이 게시본에서 workspace:* 를 이 값으로 바꿔 쓴다.
 */
/** others 는 이번에 publish 하지 않는 패키지의 버전이다. 없으면 latest 를 쓴다. workspace protocol 치환이 이 값을 쓴다. */
export function setVersions(plan, commit, others = {}) {
  for (const p of listPackages()) {
    const item = plan.find((x) => x.name === p.name);
    const json = JSON.parse(fs.readFileSync(p.file, 'utf8'));
    if (item) {
      json.version = item.version;
      json.gitHead = commit;
      json.ciCommit = commit;
    } else {
      const v = others[p.name] ?? distTags(p.name).latest;
      if (v) json.version = v;
    }
    fs.writeFileSync(p.file, `${JSON.stringify(json, null, 2)}\n`);
  }
}

export function pack(item, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const abs = path.resolve(outDir);
  const out = sh(`pnpm pack --pack-destination ${abs}`, { cwd: item.dir });
  const file = out.split('\n').filter((l) => l.endsWith('.tgz')).at(-1);
  return path.basename(file);
}

export function publishTarball(tgz, tag) {
  try {
    sh(`npm publish ${path.resolve(tgz)} --tag ${tag}`);
    return 'published';
  } catch (e) {
    const msg = `${e.stdout ?? ''}${e.stderr ?? ''}`;
    if (/cannot publish over|409|already exists|previously published/i.test(msg)) return 'exists';
    throw new Error(msg);
  }
}

/**
 * 레지스트리의 두 버전 tarball 내용이 같은지 본다. package.json 의 version·gitHead·ciCommit 과
 * 같은 scope 패키지를 가리키는 의존성 범위 값은 버전 때문에 달라지므로 비교에서 뺀다(키는 비교한다).
 * npm 이 이 레포의 .npmrc 로 인증하도록 현재 디렉터리에서 pack 한다. 받지 못하면 null.
 */
export function sameTarball(name, a, b) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'distcmp-'));
  const dirs = [];
  for (const [i, v] of [a, b].entries()) {
    const d = path.join(root, String(i));
    fs.mkdirSync(d);
    if (trySh(`npm pack ${name}@${v} --pack-destination ${d}`) === null) return null;
    const tgz = fs.readdirSync(d).find((f) => f.endsWith('.tgz'));
    sh(`tar xzf ${tgz}`, { cwd: d });
    dirs.push(path.join(d, 'package'));
  }
  const norm = (dir) => {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    delete j.version;
    delete j.gitHead;
    delete j.ciCommit;
    for (const k of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
      for (const n of Object.keys(j[k] ?? {})) if (n.startsWith(SCOPE)) j[k][n] = '<scope 버전>';
    }
    return JSON.stringify(j);
  };
  return norm(dirs[0]) === norm(dirs[1]) && ok(`diff -r -x package.json ${dirs[0]} ${dirs[1]}`);
}
