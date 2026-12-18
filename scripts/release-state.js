#!/usr/bin/env node
'use strict';

/**
 * Entscheidet im Release-Workflow, was ein Lauf tun muss.
 * Tests: tests/release_state.test.js.
 *
 * Hintergrund:
 *   - Lauf 44103244201 hat Bump-Commit und Tag v1.297.0 gepusht und ist danach
 *     beim Image-Build gescheitert. Der Neustart sah den Bump-Commit nach dem
 *     auslösenden Commit, hielt alles für erledigt und übersprang den Rest —
 *     Tag ohne Image und ohne GitHub-Release (→ Modus "resume").
 *   - Lauf 50376282662 (#655) hat den Bump-Commit "chore: bump version to
 *     1.359.2" gepusht, danach riss die Verbindung zu github.com ab: kein Tag,
 *     kein Release. Der Neustart konnte nichts sicher nachholen (→ "adopt").
 *
 * Modi:
 *   - "release": normaler Lauf — Version erhöhen, committen, taggen, Image
 *     bauen, Release anlegen.
 *   - "resume":  der Tag der Version existiert, aber kein GitHub-Release dazu.
 *     Bump/Commit/Tag entfallen; Image und Release werden für den vorhandenen
 *     Tag nachgeholt (Checkout dieses Tags).
 *   - "adopt":   ein Bump-Commit liegt auf master, sein Tag und sein Release
 *     fehlen (Abbruch zwischen Bump-Push und Tag-Push). Der Bump-Commit wird
 *     übernommen: Checkout genau dieses Commits, Image und Release daraus,
 *     Tag auf diesen Commit — kein neuer Bump. Nur, wenn der Bump-Commit
 *     ausschließlich die Version hebt (package.json, package-lock.json und
 *     der Versionsblock in CHANGELOG.md) und die Version nicht schon von
 *     einem neueren Release überholt ist; sonst "skip" bzw. ein normales
 *     Release darüber hinaus (die offene Nummer bleibt dann eine Lücke).
 *   - "skip":    schon vollständig veröffentlicht, kein releaserelevanter
 *     Commit, oder ein Zustand, aus dem sich nichts sicher nachholen lässt.
 *
 * Ein Lauf erledigt genau eine Sache. Der Release-Job läuft deshalb in zwei
 * Durchgängen nacheinander (matrix pass 1/2): Durchgang 1 holt eine offene
 * Version nach (adopt/resume) oder macht das normale Release; Durchgang 2
 * sieht danach den neuen Stand und veröffentlicht den auslösenden Commit,
 * falls er releaserelevant ist und noch nicht mit dabei war — sonst "skip".
 *
 * Aufruf (im Workflow): node scripts/release-state.js <berechneter-tag>
 *   liest GITHUB_SHA, GITHUB_REPOSITORY, RELEASABLE ("true"/"false", ob der
 *   auslösende Commit selbst ein Release auslöst; Vorgabe "true") und schreibt
 *   mode/tag/version/sha/latest nach GITHUB_OUTPUT. Braucht GH_TOKEN für die
 *   Release-Abfrage und einen Checkout von master mit allen Tags.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const BUMP_RE = /^chore: bump version to (\d+\.\d+\.\d+)$/;
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;
// Dateien, die der Schritt "Commit version bump" anfasst.
const BUMP_FILES = new Set(['package.json', 'package-lock.json', 'CHANGELOG.md']);

function parse(v) {
  const m = VERSION_RE.exec(String(v));
  if (!m) throw new Error(`keine Version: ${v}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compare(a, b) {
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

function withoutVersion(obj) {
  const copy = JSON.parse(JSON.stringify(obj));
  delete copy.version;
  if (copy.packages && copy.packages['']) delete copy.packages[''].version;
  return JSON.stringify(copy);
}

/**
 * Prüft, ob ein Bump-Commit nur die Version hebt.
 * @returns {string|null} Grund, warum er nicht übernommen werden darf, sonst null
 */
function bumpProblem({ version, parents, files, pkgOld, pkgNew, lockOld, lockNew, changelogDiff }) {
  if (parents.length !== 1) return 'Bump-Commit hat nicht genau einen Vorgänger';
  const extra = files.filter((f) => !BUMP_FILES.has(f));
  if (extra.length) return `Bump-Commit ändert auch ${extra.join(', ')}`;
  if (!files.includes('package.json') || !pkgOld || !pkgNew) return 'Bump-Commit ändert package.json nicht';
  if (pkgNew.version !== version) return `package.json nennt ${pkgNew.version}, nicht ${version}`;
  if (!VERSION_RE.test(String(pkgOld.version)) || compare(pkgOld.version, version) >= 0) {
    return `keine Erhöhung (${pkgOld.version} → ${version})`;
  }
  if (withoutVersion(pkgOld) !== withoutVersion(pkgNew)) return 'package.json ändert mehr als die Version';
  if (files.includes('package-lock.json')) {
    if (!lockOld || !lockNew) return 'package-lock.json fehlt';
    if (lockNew.version !== version) return `package-lock.json nennt ${lockNew.version}, nicht ${version}`;
    if (withoutVersion(lockOld) !== withoutVersion(lockNew)) return 'package-lock.json ändert mehr als die Version';
  }
  if (files.includes('CHANGELOG.md')) {
    // Erlaubt: der neue Versionsblock (Zeilen hinzu) und das Umbenennen eines
    // "## [Unreleased]" in die Version (scripts/changelog-release.js).
    const diffLines = String(changelogDiff || '').split('\n');
    const removed = diffLines.filter((l) => l.startsWith('-') && !l.startsWith('---'));
    if (removed.some((l) => !/^-## \[Unreleased\]\s*$/.test(l))) return 'CHANGELOG.md: Bump-Commit entfernt Einträge';
    const heading = `+## [${version}]`;
    if (!diffLines.some((l) => l.startsWith(heading))) return `CHANGELOG.md: kein Abschnitt [${version}]`;
  }
  return null;
}

/**
 * @param {object} p
 * @param {boolean}  p.releasable   der auslösende Commit selbst löst ein Release aus (fix/feat/…)
 * @param {{sha: string, subject: string}[]} p.after  Commits GITHUB_SHA..HEAD, älteste zuerst
 * @param {{sha: string, subject: string}[]} p.sinceBase  Commits seit dem letzten Tag, neueste zuerst
 * @param {string}   p.computedTag  Tag, den ein normaler Lauf anlegen würde
 * @param {string}   p.headVersion  package.json-Version auf master-HEAD
 * @param {string|null} p.baseVersion  Version des letzten Tags vX.Y.Z vor HEAD
 * @param {(tag: string) => string|null} p.tagCommit  Commit eines Tags oder null
 * @param {(tag: string) => boolean} p.releaseExists
 * @param {(sha: string, version: string) => string|null} p.checkBump  Grund gegen adopt oder null
 * @returns {{ mode: 'release'|'resume'|'adopt'|'skip', tag: string, version: string, sha: string,
 *             latest: boolean, reason: string }}
 */
function decide({
  releasable = true, after, sinceBase = [], computedTag, headVersion, baseVersion = null,
  tagCommit, releaseExists, checkBump,
}) {
  const out = (mode, version, sha, latest, reason) => ({ mode, tag: `v${version}`, version, sha, latest, reason });
  const overtaken = (version) => baseVersion && compare(baseVersion, version) > 0;

  // Eine gehobene, aber nicht veröffentlichte Version fertig machen (resume/adopt)
  // oder sagen, warum das nicht sicher geht.
  const finish = (version, bumpSha, latest) => {
    const tag = `v${version}`;
    const tagged = tagCommit(tag);
    if (tagged) {
      return out('resume', version, tagged, latest,
        `${tag} existiert ohne GitHub-Release — Image und Release werden nachgeholt`);
    }
    if (overtaken(version)) {
      return out('skip', version, '', false, `${tag} ist von v${baseVersion} überholt — bleibt eine Lücke`);
    }
    const problem = bumpSha ? checkBump(bumpSha, version) : `kein Bump-Commit für ${version} seit dem letzten Tag`;
    if (problem) return out('skip', version, '', false, `${tag} lässt sich nicht übernehmen: ${problem}`);
    return out('adopt', version, bumpSha, latest,
      `Bump auf ${version} ohne Tag und Release — Bump-Commit wird übernommen, getaggt und veröffentlicht`);
  };

  // 1) Nach dem auslösenden Commit liegt schon ein Bump: der erste hat ihn
  //    ausgeliefert (dieser Lauf beim ersten Versuch oder ein späterer Merge).
  const bump = after.find((c) => BUMP_RE.test(c.subject));
  if (bump) {
    const version = BUMP_RE.exec(bump.subject)[1];
    if (releaseExists(`v${version}`)) {
      return out('skip', version, '', false, `v${version} ist bereits veröffentlicht`);
    }
    // ":latest" nur, wenn kein neuerer Bump folgt (sonst Rückschritt).
    return finish(version, bump.sha, version === headVersion);
  }

  // 2) Nennt master eine Version, die nie fertig veröffentlicht wurde? Dann zuerst
  //    diese — der auslösende Commit folgt im zweiten Durchgang.
  const headTag = `v${headVersion}`;
  if (!releaseExists(headTag)) {
    const own = sinceBase.find((c) => c.subject === `chore: bump version to ${headVersion}`);
    const r = finish(headVersion, own ? own.sha : null, true);
    if (r.mode !== 'skip') return r;
    // Nicht sicher übernehmbar: wie bisher regulär darüber hinaus (Lücke).
    if (!releasable) return r;
    if (tagCommit(computedTag)) return out('skip', computedTag.replace(/^v/, ''), '', false, `Tag ${computedTag} existiert bereits`);
    return out('release', computedTag.replace(/^v/, ''), '', true, `${r.reason} — neues Release darüber hinaus`);
  }

  // 3) Normaler Lauf.
  const computedVersion = computedTag.replace(/^v/, '');
  if (!releasable) {
    return out('skip', computedVersion, '', false, 'auslösender Commit löst kein Release aus, nichts offen');
  }
  if (tagCommit(computedTag)) {
    return out('skip', computedVersion, '', false, `Tag ${computedTag} existiert bereits`);
  }
  return out('release', computedVersion, '', true, 'neues Release');
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function lines(s) {
  return s ? s.split('\n') : [];
}

function commits(range) {
  return lines(git(['log', '--reverse', '--format=%H %s', range])).map((l) => {
    const i = l.indexOf(' ');
    return { sha: l.slice(0, i), subject: l.slice(i + 1) };
  });
}

function jsonAt(rev, file) {
  try { return JSON.parse(git(['show', `${rev}:${file}`])); } catch { return null; }
}

function checkBumpInRepo(sha, version) {
  const parents = git(['rev-list', '--parents', '-n', '1', sha]).split(' ').slice(1);
  if (parents.length !== 1) return bumpProblem({ version, parents, files: [] });
  const [p] = parents;
  return bumpProblem({
    version,
    parents,
    files: lines(git(['diff', '--name-only', p, sha])),
    pkgOld: jsonAt(p, 'package.json'),
    pkgNew: jsonAt(sha, 'package.json'),
    lockOld: jsonAt(p, 'package-lock.json'),
    lockNew: jsonAt(sha, 'package-lock.json'),
    changelogDiff: git(['diff', '-U0', p, sha, '--', 'CHANGELOG.md']),
  });
}

function main() {
  const computedTag = process.argv[2];
  const sha = process.env.GITHUB_SHA;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!computedTag || !sha || !repo) {
    console.error('Aufruf: GITHUB_SHA=… GITHUB_REPOSITORY=… [RELEASABLE=true|false] node scripts/release-state.js <tag>');
    process.exit(2);
  }

  let baseTag = null;
  try {
    baseTag = git(['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*.[0-9]*.[0-9]*', 'HEAD']);
  } catch { /* noch kein Tag */ }

  const result = decide({
    releasable: process.env.RELEASABLE !== 'false',
    after: commits(`${sha}..HEAD`),
    sinceBase: (baseTag ? commits(`${baseTag}..HEAD`) : []).reverse(),
    computedTag,
    headVersion: JSON.parse(fs.readFileSync('package.json', 'utf8')).version,
    baseVersion: baseTag ? baseTag.replace(/^v/, '') : null,
    tagCommit: (tag) => {
      try { return git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`]); } catch { return null; }
    },
    releaseExists: (tag) => {
      try {
        execFileSync('gh', ['api', `repos/${repo}/releases/tags/${tag}`, '--silent'],
          { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
        return true;
      } catch (err) {
        // Nur "nicht gefunden" heißt "kein Release"; jeder andere Fehler bricht
        // ab, statt ein Release doppelt anzulegen oder fälschlich zu überspringen.
        if (/HTTP 404/.test(String(err.stderr))) return false;
        throw err;
      }
    },
    checkBump: checkBumpInRepo,
  });

  console.log(`mode=${result.mode} tag=${result.tag}: ${result.reason}`);
  const text = `mode=${result.mode}\ntag=${result.tag}\nversion=${result.version}\nsha=${result.sha}\nlatest=${result.latest}\n`;
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, text);
  else process.stdout.write(text);
}

if (require.main === module) main();

module.exports = { decide, bumpProblem, compare };
