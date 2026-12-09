// Keeps the toolchain on the 24h release-age floor that Hex and pnpm
// apply to dependencies. Each pin, in .tool-versions (which mise and CI
// install from), .github/toolchain.env, package.json's packageManager, or
// a workflow's or the toolchain action's `uses: owner/repo@sha # tag`,
// must be the newest stable release at least 24h old. When a published
// advisory covers that release, the pin must instead be the lowest newer
// release, not older than the pin, that no advisory covers, however young.
// While there is none, the pin moves to the newest release no advisory
// covers that is 24h old or the pin itself and not older than the pin, or
// else to the lowest newer one, however young. Without one, it stays where
// it is if it is still a release and newer than the newest release 24h
// old, or else moves to that release. Either way the check passes it with
// a note.
//
//   bun scripts/toolchain.ts check   lists each pin that is off target and
//                                    exits 1 if any is (scripts/outdated.ts)
//   bun scripts/toolchain.ts bump    moves every pin onto its target
//                                    (scripts/bump-deps.ts)
//
// Both fail closed: a release list or advisory feed that cannot be read
// exits 2. A release on GitHub is one of its repository's tags, read with
// git and dated by its annotated tag or, for a tag that is not annotated,
// by its commit, and its advisories are those OSV (osv.dev) holds, so
// nothing here asks GitHub's API, which answers only for some repositories
// where the network limits it. Other HTTP goes through curl, which tries a
// request again after a timeout, a 408, 429, 500, 502, 503 or 504 answer,
// or an HTTP/2 stream error; a git read is not tried again.
//
// main does its I/O through an Io: scripts/toolchain.test.ts drives it
// with a stand-in, and the ExUnit test stubs curl and pnpm on PATH and
// points the real git at local repositories.

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readExcludes, untilAccepted, WORKSPACE } from "./age-excludes";
import { withoutGitLocals } from "./checked-trees";

const DAY_MS = 86_400_000;
const WORKFLOWS = [
	".github/workflows/ci.yml",
	".github/workflows/audit.yml",
	".github/actions/toolchain/action.yml",
];

export type Release = { version: string; date: Date };

// The world main reads and changes.
export type Io = {
	// URL's body or, with head, its response headers or, with body, its
	// answer to that JSON posted; throws Unreadable.
	fetch: (url: string, opts?: { head?: boolean; body?: string }) => Promise<Uint8Array>;
	// `git ls-remote --tags` of the GitHub REPO: a line per tag,
	// "<sha>\trefs/tags/<tag>", and after an annotated tag's line its
	// commit's, "<sha>\trefs/tags/<tag>^{}"; throws Unreadable.
	lsRemote: (repo: string) => Promise<string>;
	// A line per one of the GitHub REPO's TAGS, "<tag> <ISO date>": when it
	// was tagged or, for a tag that is not annotated, when its commit was
	// made; throws Unreadable.
	tagDates: (repo: string, tags: string[]) => Promise<string>;
	read: (path: string) => string;
	write: (path: string, body: string) => void;
	// Re-locks pnpm after its pin moves.
	relockPnpm: () => void;
	now: number;
	log: (line: string) => void;
	error: (line: string) => void;
};

export class Unreadable extends Error {}

// ---------------------------------------------------------------- versions

function parts(version: string): { nums: number[]; pre: string } {
	const [core, ...pre] = version.replace(/^v/, "").split("-");
	return { nums: core.split(".").map(Number), pre: pre.join("-") };
}

// compare A B: negative, zero or positive as A is older, the same or newer.
// A pre-release sorts before its release.
export function compare(a: string, b: string): number {
	const x = parts(a);
	const y = parts(b);
	for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
		const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
		if (d !== 0) return d;
	}
	if (x.pre === y.pre) return 0;
	if (!x.pre) return 1;
	if (!y.pre) return -1;
	return x.pre < y.pre ? -1 : 1;
}

const major = (version: string) => parts(version).nums[0];

// inRange VERSION RANGE: whether VERSION satisfies every comparator in an
// advisory's range, such as affectedRanges writes: ">= 1.0, < 1.2",
// ">= 1.0 and < 1.2", "≥ 1.0", ">=1.0 <2.0" or "< 1.2".
export function inRange(version: string, range: string): boolean {
	const comparators = [
		...range.matchAll(/(>=|<=|≥|≤|>|<|=)?\s*v?(\d[\w.+-]*)/g),
	];
	if (comparators.length === 0) return false;
	return comparators.every(([, op = "=", bound]) => {
		const d = compare(version, bound);
		switch (op) {
			case ">=":
			case "≥":
				return d >= 0;
			case "<=":
			case "≤":
				return d <= 0;
			case ">":
				return d > 0;
			case "<":
				return d < 0;
			default:
				return d === 0;
		}
	});
}

export type Target =
	| { kind: "mature" | "fixes" | "clean" | "unfixed"; version: string }
	| null;

// target RELEASES VULNERABLE CURRENT: with VULNERABLE the version ranges
// advisories cover, as inRange reads them, the newest release at least 24h old
// or, when an advisory covers it, the lowest newer release none covers
// that is not older than CURRENT. When every newer one is covered too,
// the newest release none covers that is 24h old or the CURRENT pin and
// not older than it, "clean"; or else the lowest release newer than
// CURRENT that none covers, however young, "fixes". Else, "unfixed", the
// CURRENT pin if it is among RELEASES and newer than the newest release
// 24h old, or that release. Null when no release is 24h old.
export function target(
	releases: Release[],
	vulnerable: string[],
	current: string,
	at = Date.now(),
): Target {
	const sorted = [...releases].sort((a, b) => compare(b.version, a.version));
	const old = (r: Release) => at - r.date.getTime() >= DAY_MS;
	const mature = sorted.find(old);
	if (!mature) return null;
	const affected = (v: string) => vulnerable.some((range) => inRange(v, range));
	if (!affected(mature.version)) return { kind: "mature", version: mature.version };
	const fix = sorted
		.filter(
			(r) =>
				compare(r.version, mature.version) > 0 &&
				compare(r.version, current) >= 0 &&
				!affected(r.version),
		)
		.at(-1);
	if (fix) return { kind: "fixes", version: fix.version };
	const clean = sorted.find(
		(r) =>
			(old(r) || r.version === current) &&
			compare(r.version, current) >= 0 &&
			!affected(r.version),
	);
	if (clean) return { kind: "clean", version: clean.version };
	const backport = sorted
		.filter((r) => compare(r.version, current) > 0 && !affected(r.version))
		.at(-1);
	if (backport) return { kind: "fixes", version: backport.version };
	const listed = sorted.some((r) => r.version === current);
	return {
		kind: "unfixed",
		version: listed && compare(current, mature.version) > 0 ? current : mature.version,
	};
}

// judged RELEASES CURRENT: the versions among RELEASES that target asks
// about: the newest 24h old and each one not older than it or than CURRENT.
export function judged(releases: Release[], current: string, at = Date.now()): string[] {
	const mature = [...releases]
		.sort((a, b) => compare(b.version, a.version))
		.find((r) => at - r.date.getTime() >= DAY_MS);
	return releases
		.filter(
			(r) =>
				compare(r.version, current) >= 0 || (mature && compare(r.version, mature.version) >= 0),
		)
		.map((r) => r.version);
}

// -------------------------------------------------------------------- http

// downloadFile: a new file path in one directory for the run's downloads.
// A failed request can end the run while others are in flight, and their
// curls and gits would outlive it, downloading on; stopDownloads stops
// them, waits until they have gone, since one still stopping can write
// into the directory, and removes it.
const exiting = new AbortController();
const running = new Set<Promise<unknown>>();
let downloads = "";
let downloadCount = 0;
function downloadFile(): string {
	if (!downloads) downloads = mkdtempSync(join(tmpdir(), "toolchain-curl-"));
	return join(downloads, String(++downloadCount));
}

function spawn(args: string[], opts: { stdout: "ignore" | "pipe"; env?: Record<string, string | undefined> }) {
	const proc = Bun.spawn(args, { stdin: "ignore", stderr: "pipe", signal: exiting.signal, ...opts });
	running.add(proc.exited);
	proc.exited.finally(() => running.delete(proc.exited));
	return proc;
}

async function stopDownloads() {
	exiting.abort();
	await Promise.allSettled([...running]);
	if (downloads) rmSync(downloads, { recursive: true, force: true });
}

const CURL_RETRIES = 3;

async function curl(
	url: string,
	opts: { head?: boolean; body?: string } = {},
): Promise<Uint8Array> {
	// Abandons a try when connecting takes 30s or a transfer stays under
	// 1 KiB/s for a minute, not after a fixed time: a release archive can
	// take minutes on a slow link. curl tries again, CURL_RETRIES times at
	// most, after a timeout or a 408, 429, 500, 502, 503 or 504 answer; a
	// curl that ends in an HTTP/2 stream error (exit 92), which --retry
	// leaves out, is run again as often.
	const args = [
		"curl",
		"-sSfL",
		"--connect-timeout",
		"30",
		"--speed-limit",
		"1024",
		"--speed-time",
		"60",
		"--retry",
		String(CURL_RETRIES),
	];
	if (opts.head) args.push("-I");
	if (opts.body !== undefined) args.push("--json", opts.body);
	// curl empties a file, not a pipe, before trying again, so the body
	// holds no part of a failed try.
	const out = downloadFile();
	args.push("-o", out, url);
	try {
		for (let retry = 0; ; retry++) {
			const proc = spawn(args, { stdout: "ignore" });
			const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
			if (code === 92 && retry < CURL_RETRIES) continue;
			// curl writes an error line for each try, and can follow the last,
			// the one it gave up on, with advice.
			const gaveUp = err.split("\n").findLast((line) => line.startsWith("curl: ("));
			if (code !== 0) throw new Unreadable(`${url}: ${gaveUp || `curl exit ${code}`}`);
			return readFileSync(out);
		}
	} finally {
		rmSync(out, { force: true });
	}
}

// git ARGS: git's output, for WHAT; throws Unreadable when it fails, with
// the last error git wrote, which advice can follow, or else its last
// line. A transfer under 1 KiB/s for a minute fails. Git runs without the
// variables it exports to a hook, such as GIT_DIR in a linked worktree,
// which would send its fetches into the checkout's own repository, and in
// the C locale, so its errors read the same everywhere. The settings a
// caller passes git through the environment, such as a proxy, stay.
let hookFree: Record<string, string | undefined> | undefined;
function gitEnv() {
	if (!hookFree) {
		const locals = Bun.spawnSync(["git", "rev-parse", "--local-env-vars"]);
		if (locals.exitCode !== 0)
			throw new Unreadable(`git rev-parse --local-env-vars failed: ${locals.stderr.toString().trim().split("\n").at(-1) || `git exit ${locals.exitCode}`}`);
		const drop = locals.stdout.toString().split("\n").filter((name) => !name.startsWith("GIT_CONFIG"));
		hookFree = { ...withoutGitLocals(process.env, drop.join("\n")), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
	}
	return hookFree;
}

async function git(args: string[], what: string): Promise<string> {
	const proc = spawn(["git", "-c", "http.lowSpeedLimit=1024", "-c", "http.lowSpeedTime=60", ...args], {
		stdout: "pipe",
		env: gitEnv(),
	});
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) {
		const lines = err.trim().split("\n");
		const why = lines.findLast((line) => /^(fatal|error): /.test(line)) ?? lines.at(-1);
		throw new Unreadable(`${what}: ${why || `git exit ${code}`}`);
	}
	return out;
}

const remote = (repo: string) => `https://github.com/${repo}`;

// The dates come from a shallow fetch of the tags alone, without their
// trees, into a repository of its own.
async function tagDates(repo: string, tags: string[]): Promise<string> {
	const dir = downloadFile();
	const what = `${repo} tag dates`;
	try {
		await git(["init", "-q", "--bare", dir], what);
		const refs = tags.map((tag) => `+refs/tags/${tag}:refs/tags/${tag}`);
		await git(
			["-C", dir, "fetch", "-q", "--depth=1", "--filter=tree:0", "--no-tags", remote(repo), ...refs],
			what,
		);
		return await git(
			["-C", dir, "for-each-ref", "--format=%(refname:strip=2) %(creatordate:iso-strict)", "refs/tags"],
			what,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function text(io: Io, url: string, opts?: { body?: string }): Promise<string> {
	return new TextDecoder().decode(await io.fetch(url, opts));
}

async function json(io: Io, url: string, opts?: { body?: string }): Promise<unknown> {
	const body = await text(io, url, opts);
	try {
		return JSON.parse(body);
	} catch {
		throw new Unreadable(`${url}: not JSON`);
	}
}

function date(value: unknown, what: string): Date {
	const d = new Date(String(value));
	if (Number.isNaN(d.getTime())) throw new Unreadable(`${what}: no readable date`);
	return d;
}

async function sha256(io: Io, urls: string[]): Promise<string> {
	const hash = createHash("sha256");
	for (const url of urls) hash.update(await io.fetch(url));
	return hash.digest("hex");
}

// ----------------------------------------------------------- release feeds

// How many of a repository's newest matching tags are dated: enough to hold
// the pin and every release since.
const TAGS_DATED = 40;

// tags REPO: each tag of the GitHub REPO with its commit. Read once per Io
// and REPO.
const tagsRead = new WeakMap<Io, Map<string, Promise<Map<string, string>>>>();
function tags(io: Io, repo: string): Promise<Map<string, string>> {
	let repos = tagsRead.get(io);
	if (!repos) {
		repos = new Map();
		tagsRead.set(io, repos);
	}
	let read = repos.get(repo);
	if (!read) {
		read = (async () => {
			const found = new Map<string, string>();
			for (const line of (await io.lsRemote(repo)).split("\n")) {
				const m = line.match(/^([0-9a-f]{40})\trefs\/tags\/(.+?)(\^\{\})?$/);
				// An annotated tag's own line names the tag, not its commit.
				if (m && (m[3] || !found.has(m[2]))) found.set(m[2], m[1]);
			}
			return found;
		})();
		repos.set(repo, read);
	}
	return read;
}

// tagReleases REPO TAG: the GitHub REPO's releases, read from its tags that
// match TAG: the newest TAGS_DATED of them, versioned by TAG's first group
// and dated by its annotated tag or, for a tag that is not annotated, by its
// commit.
async function tagReleases(io: Io, repo: string, tag: RegExp): Promise<Release[]> {
	const matching = [...(await tags(io, repo)).keys()]
		.flatMap((name) => {
			const m = name.match(tag);
			return m ? [{ name, version: m[1] }] : [];
		})
		.sort((a, b) => compare(b.version, a.version))
		.slice(0, TAGS_DATED);
	if (matching.length === 0) throw new Unreadable(`${repo}: no tag matches ${tag}`);
	const listed = await io.tagDates(
		repo,
		matching.map((t) => t.name),
	);
	const dates = new Map(
		listed.split("\n").flatMap((line) => {
			const space = line.indexOf(" ");
			return space > 0 ? [[line.slice(0, space), line.slice(space + 1)] as const] : [];
		}),
	);
	return matching.map(({ name, version }) => ({ version, date: date(dates.get(name), `${repo} ${name}`) }));
}

async function tagSha(io: Io, repo: string, tag: string): Promise<string> {
	const sha = (await tags(io, repo)).get(tag);
	if (!sha) throw new Unreadable(`${repo} ${tag}: no commit`);
	return sha;
}

// -------------------------------------------------------------- advisories

const OSV = "https://api.osv.dev/v1/query";

type Affected = {
	package?: { ecosystem?: string; name?: string };
	ranges?: { type?: string; events?: Record<string, string>[] }[];
	versions?: string[];
};
type Advisory = { withdrawn?: string; affected?: Affected[] };

// osv QUERY: the advisories OSV holds for QUERY, a package or a commit,
// but for those withdrawn. OSV answers a long list in pages.
async function osv(io: Io, query: object, what: string): Promise<Advisory[]> {
	const found: Advisory[] = [];
	for (let page: string | undefined; ; ) {
		const answer = (await json(io, OSV, {
			body: JSON.stringify(page ? { ...query, page_token: page } : query),
		})) as { vulns?: unknown; next_page_token?: string } | null;
		const vulns = answer && typeof answer === "object" ? (answer.vulns ?? []) : null;
		if (!Array.isArray(vulns)) throw new Unreadable(`${what} advisories: not a list`);
		found.push(...(vulns as Advisory[]));
		page = answer?.next_page_token;
		if (!page) return found.filter((v) => !v.withdrawn);
	}
}

// An OSV range lists events in order: the version that brought the flaw
// in, then the one that fixed it or the last it affects. One that brings
// it in and names no end is open. An advisory with no such range lists
// each version instead.
function affectedRanges(affected: Affected): string[] {
	const found: string[] = [];
	for (const range of affected.ranges ?? []) {
		if (range.type !== "SEMVER" && range.type !== "ECOSYSTEM") continue;
		let from: string | undefined;
		for (const event of range.events ?? []) {
			if (event.introduced !== undefined) from = event.introduced;
			const end =
				event.fixed !== undefined
					? `< ${event.fixed}`
					: event.last_affected !== undefined
						? `<= ${event.last_affected}`
						: undefined;
			if (end === undefined) continue;
			found.push(from && from !== "0" ? `>= ${from}, ${end}` : end);
			from = undefined;
		}
		if (from !== undefined) found.push(`>= ${from}`);
	}
	return found.length > 0 ? found : (affected.versions ?? []).map((v) => `= ${v}`);
}

// packageAdvisories ECOSYSTEM NAME: the vulnerable ranges of OSV's
// advisories for the package NAME.
async function packageAdvisories(io: Io, ecosystem: string, name: string): Promise<string[]> {
	const advisories = await osv(io, { package: { ecosystem, name } }, name);
	return advisories.flatMap((a) =>
		(a.affected ?? []).flatMap((affected) =>
			affected.package?.ecosystem === ecosystem &&
			affected.package?.name?.toLowerCase() === name.toLowerCase()
				? affectedRanges(affected)
				: [],
		),
	);
}

// commitAdvisories REPO TAG VERSIONS: a range for each of VERSIONS that
// OSV holds an advisory for, asked by the commit of its tag, TAG(version):
// a tool that is no package has no ranges of versions to ask for.
async function commitAdvisories(
	io: Io,
	repo: string,
	tag: (version: string) => string,
	versions: string[],
): Promise<string[]> {
	const covered = await Promise.all(
		versions.map(async (version) => {
			const commit = await tagSha(io, repo, tag(version));
			const found = await osv(io, { commit }, `${repo} ${tag(version)}`);
			return found.length > 0 ? [`= ${version}`] : [];
		}),
	);
	return covered.flat();
}

// builds URL PATTERN: the matches of PATTERN against the name opening each
// line of a list of builds (CSV or space-separated).
async function builds(io: Io, url: string, pattern: RegExp): Promise<RegExpMatchArray[]> {
	return (await text(io, url)).split("\n").flatMap((line) => {
		const m = line.split(/[ ,]/)[0]?.match(pattern);
		return m ? [m] : [];
	});
}

// Erlang/OTP and Elixir releases are dated by their tags, not by the
// build lists, whose dates a rebuild of an old release resets.

// Elixir releases Hex builds, with the OTP major of each build. Fetched
// once per Io, as both the OTP and the Elixir pin read them.
const elixirFetched = new WeakMap<Io, Promise<(Release & { otp: number })[]>>();
function elixirReleases(io: Io): Promise<(Release & { otp: number })[]> {
	let releases = elixirFetched.get(io);
	if (!releases) {
		releases = (async () => {
			const [released, built] = await Promise.all([
				tagReleases(io, "elixir-lang/elixir", /^v(\d+\.\d+\.\d+)$/),
				builds(io, "https://builds.hex.pm/builds/elixir/builds.txt", /^v(\d+\.\d+\.\d+)-otp-(\d+)$/),
			]);
			return built.flatMap(([, version, otp]) => {
				const r = released.find((x) => x.version === version);
				return r ? [{ ...r, otp: Number(otp) }] : [];
			});
		})();
		elixirFetched.set(io, releases);
	}
	return releases;
}

// OTP releases built for the runners CI uses, macOS arm64 (ci.yml's test)
// and Ubuntu 24.04 (ci.yml's current, audit.yml), on a major Elixir has a release 24h old built
// for, so the Elixir pin can follow.
async function otpReleases(io: Io): Promise<Release[]> {
	const stable = /^OTP-(\d+(?:\.\d+)*)$/;
	const [released, mac, ubuntu, elixir] = await Promise.all([
		tagReleases(io, "erlang/otp", stable),
		builds(
			io,
			"https://raw.githubusercontent.com/erlef/otp_builds/refs/heads/main/builds/aarch64-apple-darwin.csv",
			stable,
		),
		builds(io, "https://builds.hex.pm/builds/otp/ubuntu-24.04/builds.txt", stable),
		elixirReleases(io),
	]);
	return released.filter(
		(r) =>
			mac.some((m) => m[1] === r.version) &&
			ubuntu.some((u) => u[1] === r.version) &&
			elixir.some((e) => e.otp === major(r.version) && io.now - e.date.getTime() >= DAY_MS),
	);
}

// npmReleases NAME: NAME's releases up to its "latest" dist-tag; newer
// ones are tagged for testing, such as pnpm's "next-12".
async function npmReleases(io: Io, name: string): Promise<Release[]> {
	const doc = (await json(io, `https://registry.npmjs.org/${name}`)) as {
		time?: Record<string, string>;
		"dist-tags"?: { latest?: string };
	};
	const latest = doc["dist-tags"]?.latest;
	if (!doc.time || !latest) throw new Unreadable(`${name}: npm lists no publish times`);
	return Object.entries(doc.time).flatMap(([version, when]) =>
		/^\d+\.\d+\.\d+$/.test(version) && compare(version, latest) <= 0
			? [{ version, date: date(when, `${name} ${version}`) }]
			: [],
	);
}

// GNU bash: a release is a version with its official patches, as
// "5.3.9", dated by the newest file's Last-Modified.
const GNU = "https://ftp.gnu.org/gnu/bash";

export function gnuBashFiles(version: string): string[] {
	const [major, minor, level = "0"] = version.split(".");
	const base = `${major}.${minor}`;
	const files = [`${GNU}/bash-${base}.tar.gz`];
	for (let i = 1; i <= Number(level); i++)
		files.push(`${GNU}/bash-${base}-patches/bash${major}${minor}-${String(i).padStart(3, "0")}`);
	return files;
}

async function lastModified(io: Io, url: string): Promise<Date> {
	const headers = new TextDecoder().decode(await io.fetch(url, { head: true }));
	const m = [...headers.matchAll(/^last-modified:\s*(.+?)\s*$/gim)].at(-1);
	return date(m?.[1], `${url} Last-Modified`);
}

async function gnuBashReleases(io: Io): Promise<Release[]> {
	const listing = await text(io, `${GNU}/`);
	const bases = [...listing.matchAll(/href="bash-(\d+\.\d+)\.tar\.gz"/g)]
		.map((m) => m[1])
		.sort(compare)
		.reverse();
	if (bases.length === 0) throw new Unreadable(`${GNU}/: lists no bash release`);
	// Only the newest patch levels can be under 24h old; date each down
	// to the first that is not, into the previous version when a new one
	// has none 24h old yet. A version GNU has not patched has no patches
	// directory.
	const releases: Release[] = [];
	for (const base of bases) {
		const [major, minor] = base.split(".");
		const patches = listing.includes(`href="bash-${base}-patches/"`)
			? [
					...(await text(io, `${GNU}/bash-${base}-patches/`)).matchAll(
						new RegExp(`href="bash${major}${minor}-(\\d{3})"`, "g"),
					),
				].map((m) => Number(m[1]))
			: [];
		for (let i = Math.max(0, ...patches); i >= 0; i--) {
			const version = `${base}.${i}`;
			const date = await lastModified(io, gnuBashFiles(version).at(-1) as string);
			releases.push({ version, date });
			if (io.now - date.getTime() >= DAY_MS) return releases;
		}
	}
	return releases;
}

// Graphviz releases on GitLab, with the source tarball as a package.
const GRAPHVIZ = "https://gitlab.com/api/v4/projects/4207231";

export function graphvizFiles(version: string): string[] {
	return [`${GRAPHVIZ}/packages/generic/graphviz-releases/${version}/graphviz-${version}.tar.xz`];
}

async function graphvizReleases(io: Io): Promise<Release[]> {
	const list = await json(io, `${GRAPHVIZ}/releases?per_page=100`);
	if (!Array.isArray(list)) throw new Unreadable("graphviz releases: not a list");
	return list.flatMap((r) => {
		const m = String(r.tag_name).match(/^(\d+\.\d+\.\d+)$/);
		return m && !r.upcoming_release
			? [{ version: m[1], date: date(r.released_at, `graphviz ${r.tag_name}`) }]
			: [];
	});
}

// ------------------------------------------------------------------- pins

function readFile(io: Io, path: string): string {
	try {
		return io.read(path);
	} catch {
		throw new Unreadable(`${path}: cannot read`);
	}
}

// A file of pins, one per line: .tool-versions' "name version" or
// toolchain.env's "KEY=value".
type PinFile = { path: string; line: (key: string) => RegExp; format: (key: string, value: string) => string };

const TOOL_VERSIONS: PinFile = {
	path: ".tool-versions",
	line: (key) => new RegExp(`^${key}[ \\t]+(\\S+).*$`, "m"),
	format: (key, value) => `${key} ${value}`,
};

const TOOLCHAIN_ENV: PinFile = {
	path: ".github/toolchain.env",
	line: (key) => new RegExp(`^${key}=(.*)$`, "m"),
	format: (key, value) => `${key}=${value}`,
};

function getPin(io: Io, file: PinFile, key: string): string {
	const m = readFile(io, file.path).match(file.line(key));
	if (!m) throw new Unreadable(`${file.path}: no ${key}`);
	return m[1];
}

function setPins(io: Io, file: PinFile, values: Record<string, string>) {
	let body = readFile(io, file.path);
	for (const [key, value] of Object.entries(values)) {
		if (!file.line(key).test(body)) throw new Unreadable(`${file.path}: no ${key}`);
		body = body.replace(file.line(key), file.format(key, value));
	}
	io.write(file.path, body);
}

type Pin = {
	name: string;
	current: string;
	releases: () => Promise<Release[]>;
	// The version ranges advisories cover; a pin that asks by commit asks
	// for VERSIONS alone.
	advisories: (versions: string[]) => Promise<string[]>;
	// Rewrites the pin to VERSION.
	bump: (version: string) => Promise<void>;
	// Extra checks on the pin as it stands, each a reason it is wrong.
	verify?: () => Promise<string[]>;
};

// filePin: the pin KEY in FILE. With ASSET, the release's download URLs,
// the file also holds their combined SHA-256 under SHA_KEY.
function filePin(
	io: Io,
	file: PinFile,
	key: string,
	name: string,
	releases: () => Promise<Release[]>,
	advisories: (versions: string[]) => Promise<string[]>,
	asset?: { shaKey: string; urls: (version: string) => string[] },
): Pin {
	return {
		name,
		current: getPin(io, file, key),
		releases,
		advisories,
		bump: async (version) =>
			setPins(io, file, {
				[key]: version,
				...(asset ? { [asset.shaKey]: await sha256(io, asset.urls(version)) } : {}),
			}),
	};
}

const none = async () => [] as string[];

function filePins(io: Io): Pin[] {
	const otp = getPin(io, TOOL_VERSIONS, "erlang");
	const download = (repo: string, path: (v: string) => string) => (v: string) => [
		`https://github.com/${repo}/releases/download/${path(v)}`,
	];
	return [
		filePin(
			io,
			TOOL_VERSIONS,
			"erlang",
			"Erlang/OTP",
			() => otpReleases(io),
			(versions) => commitAdvisories(io, "erlang/otp", (v) => `OTP-${v}`, versions),
		),
		// Hex builds Elixir for each OTP major.
		filePin(
			io,
			TOOL_VERSIONS,
			"elixir",
			"Elixir",
			async () => (await elixirReleases(io)).filter((e) => e.otp === major(otp)),
			(versions) => commitAdvisories(io, "elixir-lang/elixir", (v) => `v${v}`, versions),
		),
		filePin(
			io,
			TOOL_VERSIONS,
			"bun",
			"bun",
			() => tagReleases(io, "oven-sh/bun", /^bun-v(\d+\.\d+\.\d+)$/),
			(versions) => commitAdvisories(io, "oven-sh/bun", (v) => `bun-v${v}`, versions),
		),
		filePin(
			io,
			TOOLCHAIN_ENV,
			"HEX_VERSION",
			"Hex",
			() => tagReleases(io, "hexpm/hex", /^v(\d+\.\d+\.\d+)$/),
			(versions) => commitAdvisories(io, "hexpm/hex", (v) => `v${v}`, versions),
		),
		filePin(
			io,
			TOOLCHAIN_ENV,
			"REBAR3_VERSION",
			"rebar3",
			() => tagReleases(io, "erlang/rebar3", /^(\d+\.\d+\.\d+)$/),
			(versions) => commitAdvisories(io, "erlang/rebar3", (v) => v, versions),
			{ shaKey: "REBAR3_SHA256", urls: download("erlang/rebar3", (v) => `${v}/rebar3`) },
		),
		filePin(
			io,
			TOOLCHAIN_ENV,
			"CLJ_KONDO_VERSION",
			"clj-kondo",
			() => tagReleases(io, "clj-kondo/clj-kondo", /^v(\d{4}\.\d{2}\.\d{2})$/),
			(versions) => commitAdvisories(io, "clj-kondo/clj-kondo", (v) => `v${v}`, versions),
			{
				shaKey: "CLJ_KONDO_SHA256",
				urls: download("clj-kondo/clj-kondo", (v) => `v${v}/clj-kondo-${v}-macos-aarch64.zip`),
			},
		),
		filePin(
			io,
			TOOLCHAIN_ENV,
			"PLANTUML_VERSION",
			"PlantUML",
			() => tagReleases(io, "plantuml/plantuml", /^v(\d+\.\d+\.\d+)$/),
			(versions) => commitAdvisories(io, "plantuml/plantuml", (v) => `v${v}`, versions),
			{
				shaKey: "PLANTUML_SHA256",
				urls: download("plantuml/plantuml", (v) => `v${v}/native-plantuml-macos-arm64-${v}.zip`),
			},
		),
		// GNU publishes no advisory feed for bash.
		filePin(io, TOOLCHAIN_ENV, "GNU_BASH_VERSION", "GNU bash", () => gnuBashReleases(io), none, {
			shaKey: "GNU_BASH_SHA256",
			urls: gnuBashFiles,
		}),
		// No advisories are read for Graphviz, whose repository is on GitLab.
		filePin(io, TOOLCHAIN_ENV, "GRAPHVIZ_VERSION", "Graphviz", () => graphvizReleases(io), none, {
			shaKey: "GRAPHVIZ_SHA256",
			urls: graphvizFiles,
		}),
	];
}

function pnpmPin(io: Io): Pin {
	const pkg = readFile(io, "package.json");
	const current = pkg.match(/"packageManager":\s*"pnpm@([^"]+)"/)?.[1];
	if (!current) throw new Unreadable("package.json: no pnpm packageManager");
	return {
		name: "pnpm",
		current,
		releases: () => npmReleases(io, "pnpm"),
		advisories: () => packageAdvisories(io, "npm", "pnpm"),
		bump: async (version) => {
			io.write(
				"package.json",
				readFile(io, "package.json").replace(
					/("packageManager":\s*"pnpm@)[^"]+"/,
					`$1${version}"`,
				),
			);
			io.relockPnpm();
		},
	};
}

// actionPins: one pin per action repo the WORKFLOWS files use, as
// `uses: owner/repo[/path]@<40-hex sha> # <tag>`.
function actionPins(io: Io): Pin[] {
	const uses = new Map<string, { sha: string; tag: string }>();
	const bad: string[] = [];
	for (const file of WORKFLOWS) {
		for (const line of readFile(io, file).split("\n")) {
			const m = line.match(/^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/);
			if (!m || m[1].startsWith("./")) continue;
			const pin = m[1].match(/^([\w.-]+\/[\w.-]+)(?:\/[^@]*)?@([0-9a-f]{40})$/);
			const tag = m[2].match(/^\s+#\s+(v?\d+(?:\.\d+)*)\s*$/)?.[1];
			if (!pin || !tag) {
				bad.push(`${file}: ${m[1]}${m[2]}`);
				continue;
			}
			const seen = uses.get(pin[1]);
			if (seen && (seen.sha !== pin[2] || seen.tag !== tag))
				bad.push(`${file}: ${pin[1]} pinned two ways`);
			uses.set(pin[1], { sha: pin[2], tag });
		}
	}
	if (bad.length)
		throw new Unreadable(
			`each remote action needs one \`owner/repo@<sha> # <tag>\` pin:\n  ${bad.join("\n  ")}`,
		);
	return [...uses].map(([repo, { sha, tag }]) => ({
		name: repo,
		current: tag,
		// A release has a full version: "v7" is a tag an action moves along
		// its major's releases.
		releases: () => tagReleases(io, repo, /^(v?\d+\.\d+\.\d+)$/),
		advisories: () => packageAdvisories(io, "GitHub Actions", repo),
		verify: async () => {
			const real = await tagSha(io, repo, tag);
			return real === sha ? [] : [`${sha} is not ${tag}'s commit ${real}`];
		},
		bump: async (version) => {
			const next = await tagSha(io, repo, version);
			for (const file of WORKFLOWS) {
				const escaped = repo.replace(/[.]/g, "\\.");
				io.write(
					file,
					readFile(io, file).replace(
						new RegExp(`(uses:\\s*${escaped}(?:/[^@\\s]*)?@)[0-9a-f]{40}(\\s+#\\s+)\\S+`, "g"),
						`$1${next}$2${version}`,
					),
				);
			}
		},
	}));
}

// -------------------------------------------------------------------- main

type Verdict = { pin: Pin; target: NonNullable<Target>; problems: string[] };

async function judge(io: Io, pin: Pin): Promise<Verdict> {
	const [releases, problems] = await Promise.all([
		pin.releases(),
		pin.verify?.() ?? Promise.resolve([]),
	]);
	const advisories = await pin.advisories(judged(releases, pin.current, io.now));
	const t = target(releases, advisories, pin.current, io.now);
	if (!t) throw new Unreadable(`${pin.name}: no release is 24h old`);
	return { pin, target: t, problems };
}

export async function main(mode: string, io: Io): Promise<number> {
	if (mode !== "check" && mode !== "bump") {
		io.error("usage: bun scripts/toolchain.ts check|bump");
		return 2;
	}
	const prefix = mode === "check" ? "" : "pre-commit: ";
	let verdicts: Verdict[];
	try {
		// The Elixir pin follows the OTP major, so OTP moves first.
		let pins = [...filePins(io), pnpmPin(io), ...actionPins(io)];
		if (mode === "bump") {
			const otp = pins.find((p) => p.name === "Erlang/OTP") as Pin;
			const want = (await judge(io, otp)).target.version;
			if (otp.current !== want) {
				await otp.bump(want);
				io.log(`${prefix}toolchain: ${otp.name} ${otp.current} -> ${want}`);
			}
			pins = [...filePins(io), pnpmPin(io), ...actionPins(io)];
		}
		verdicts = await Promise.all(pins.map((pin) => judge(io, pin)));
	} catch (e) {
		io.error(
			`${prefix}scripts/toolchain.ts: ${e instanceof Error ? e.message : e} — cannot check the toolchain.`,
		);
		return 2;
	}
	let off = 0;
	for (const { pin, target: t, problems } of verdicts) {
		const want = t.version;
		const why =
			t.kind === "fixes"
				? " (fixes an advisory on the newest release 24h old)"
				: t.kind === "unfixed"
					? " (an advisory covers it; no release fixes it yet)"
					: t.kind === "clean"
						? " (an advisory covers the newest release 24h old; no release fixes it yet)"
						: "";
		if (pin.current === want && problems.length === 0) {
			if (mode === "check") io.log(`current: ${pin.name} ${want}${why}`);
			continue;
		}
		off++;
		if (mode === "check") {
			for (const p of problems) io.log(`BLOCKED: ${pin.name} ${pin.current}: ${p}`);
			if (pin.current !== want)
				io.log(`BLOCKED: ${pin.name} is pinned to ${pin.current}; the target is ${want}${why}`);
			continue;
		}
		try {
			await pin.bump(want);
		} catch (e) {
			io.error(
				`${prefix}scripts/toolchain.ts: could not move ${pin.name} to ${want}: ${e instanceof Error ? e.message : e}`,
			);
			return 2;
		}
		io.log(`${prefix}toolchain: ${pin.name} ${pin.current} -> ${want}${why}`);
	}
	return mode === "check" && off > 0 ? 1 : 0;
}

// The world as it is: HTTP through curl, tags through git, files in the
// working directory.
const world = (): Io => ({
	fetch: curl,
	lsRemote: (repo) => git(["ls-remote", "--tags", remote(repo)], `${repo} tags`),
	tagDates,
	read: (path) => readFileSync(path, "utf8"),
	write: writeFileSync,
	// pnpm-lock.yaml locks pnpm itself too, so it is re-resolved, with an
	// exact minimumReleaseAgeExclude entry for each part of a pnpm under
	// 24h old (scripts/age-excludes.ts).
	relockPnpm: () => {
		const workspace = readFileSync(WORKSPACE, "utf8");
		untilAccepted(["pnpm", "install", "--lockfile-only", "--ignore-scripts"], workspace, readExcludes(workspace));
	},
	now: Date.now(),
	log: console.log,
	error: console.error,
});

if (import.meta.main) {
	const code = await main(process.argv[2] ?? "", world());
	await stopDownloads();
	process.exit(code);
}
