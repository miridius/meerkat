// Drives scripts/toolchain.ts's main through a stand-in Io: the web is a
// map of URL to body, each GitHub repository a map of tag to commit and
// date, OSV a list of what it covers, the files a map of path to text. The
// ExUnit test test/scripts/toolchain_test.exs covers the seams this leaves
// out: curl, git, pnpm and the files on disk.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, test } from "bun:test";
import { compare, type Io, inRange, judged, main, target, Unreadable } from "./toolchain";

const NOW = Date.parse("2026-11-12T12:00:00Z");
const OLD = "2020-01-01T00:00:00Z";
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

const TOOL_VERSIONS = "erlang 29.1.2\nelixir 1.20.4\nbun 1.4.3\n";
const ENV = `# pins
HEX_VERSION=2.5.3
REBAR3_VERSION=3.27.3
REBAR3_SHA256=aaa
CLJ_KONDO_VERSION=2026.08.04
CLJ_KONDO_SHA256=bbb
PLANTUML_VERSION=1.2026.8
PLANTUML_SHA256=ccc
GNU_BASH_VERSION=5.3.2
GNU_BASH_SHA256=ddd
GRAPHVIZ_VERSION=16.1.0
GRAPHVIZ_SHA256=eee
`;
const CHECKOUT = "a".repeat(40);
const CHECKOUT_NEXT = "b".repeat(40);
const WORKFLOWS = {
	".github/workflows/ci.yml": `jobs:\n  test:\n    steps:\n      - uses: actions/checkout@${CHECKOUT} # v7.0.1\n      - uses: ./.github/actions/local\n`,
	".github/workflows/audit.yml": `jobs:\n  audit:\n    steps:\n      - uses: actions/checkout@${CHECKOUT} # v7.0.1\n`,
	".github/actions/toolchain/action.yml": `runs:\n  using: composite\n  steps:\n    - uses: actions/checkout@${CHECKOUT} # v7.0.1\n`,
};

// A body, or one per read of its URL, counted from 1.
type Body = string | ((read: number) => string);

let web: Map<string, Body>;
// Each repository's tags. A tag with an `object` is annotated: ls-remote
// lists the tag object first, then its commit.
type Tag = { sha: string; at: string; object?: string };
let repos: Map<string, Map<string, Tag>>;
// What OSV answers, by commit: each repository's covered ranges of
// versions, a tag's version being what follows its prefix. By package:
// each "ecosystem name"'s advisories.
let covered: Map<string, { ranges: string[]; withdrawn?: string }>;
let packages: Map<string, unknown[]>;
// The commits OSV was asked about, in order.
let asked: string[];
let heads: Map<string, string>;
let reads: Map<string, number>;
let files: Map<string, string>;
let relocks: number;

const io: Io = {
	fetch: async (url, opts = {}) => {
		const n = (reads.get(url) ?? 0) + 1;
		reads.set(url, n);
		const body = opts.head ? heads.get(url) : web.get(url);
		const served = typeof body === "function" ? body(n) : body;
		if (served !== undefined) return new TextEncoder().encode(served);
		if (url === OSV && opts.body !== undefined) return new TextEncoder().encode(JSON.stringify(osv(JSON.parse(opts.body))));
		throw new Unreadable(`${url}: curl: (22) 404`);
	},
	lsRemote: async (repo) => {
		reads.set(`tags ${repo}`, (reads.get(`tags ${repo}`) ?? 0) + 1);
		if (unreachable.has(repo)) throw new Unreadable(`${repo} tags: fatal: unable to access`);
		return [...(repos.get(repo) ?? [])]
			.map(([tag, { sha, object }]) =>
				object ? `${object}\trefs/tags/${tag}\n${sha}\trefs/tags/${tag}^{}\n` : `${sha}\trefs/tags/${tag}\n`,
			)
			.join("");
	},
	tagDates: async (repo, tags) => {
		dated.set(repo, tags);
		return tags.map((tag) => `${tag} ${repos.get(repo)?.get(tag)?.at}\n`).join("");
	},
	read: (path) => {
		const text = files.get(path);
		if (text === undefined) throw new Error(`ENOENT ${path}`);
		return text;
	},
	write: (path, body) => {
		files.set(path, body);
	},
	relockPnpm: () => {
		relocks++;
	},
	now: NOW,
	log: (line) => out.push(line),
	error: (line) => out.push(line),
};
let out: string[];
// The repositories git cannot reach, and the tags each one's dates were
// asked for.
let unreachable: Set<string>;
let dated: Map<string, string[]>;

const OSV = "https://api.osv.dev/v1/query";

// OSV's answer to QUERY.
function osv(query: { commit?: string; package?: { ecosystem: string; name: string } }): { vulns?: unknown[] } {
	if (query.package) return { vulns: packages.get(`${query.package.ecosystem} ${query.package.name}`) };
	asked.push(query.commit as string);
	for (const [repo, tags] of repos) {
		for (const [tag, { sha }] of tags) {
			if (sha !== query.commit) continue;
			const rule = covered.get(repo);
			const hit = rule?.ranges.some((range) => inRange(tag.replace(/^\D*/, ""), range));
			return hit ? { vulns: [{ id: "CVE-1", withdrawn: rule?.withdrawn }] } : {};
		}
	}
	return {};
}

async function toolchain(mode: string): Promise<{ code: number; out: string }> {
	out = [];
	const code = await main(mode, { ...io });
	return { code, out: out.map((line) => `${line}\n`).join("") };
}

// ------------------------------------------------------------- fixtures

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");

const serve = (url: string, body: Body) => web.set(url, body);

// A repository's release tags, each with its date. A tag keeps a commit
// set for it before.
type Rel = [tag: string, at: string];
const commitOf = (repo: string, tag: string) => sha1(`${repo} ${tag}`);
const github = (repo: string, releases: Rel[]) => {
	const before = repos.get(repo);
	repos.set(repo, new Map(releases.map(([tag, at]) => [tag, { sha: before?.get(tag)?.sha ?? commitOf(repo, tag), at }])));
};
const commit = (repo: string, tag: string, sha: string) => {
	const t = repos.get(repo)?.get(tag) as Tag;
	t.sha = sha;
};

// OTP RELEASES tagged on GitHub, each built for both runners, or for Ubuntu only
// those UBUNTU lists. Each build is dated now, as a rebuild would.
function otp(releases: [string, string][], ubuntu?: string[]) {
	const versions = releases.map(([v]) => v);
	github(
		"erlang/otp",
		releases.map(([v, at]) => [`OTP-${v}`, at]),
	);
	serve(
		"https://raw.githubusercontent.com/erlef/otp_builds/refs/heads/main/builds/aarch64-apple-darwin.csv",
		`ref_name,ref,datetime,sha256\nmaster,abc,${OLD},def\n${versions.map((v) => `OTP-${v},abc,${hoursAgo(0)},def\n`).join("")}`,
	);
	serve(
		"https://builds.hex.pm/builds/otp/ubuntu-24.04/builds.txt",
		(ubuntu ?? versions).map((v) => `OTP-${v} abc ${hoursAgo(0)} def\n`).join(""),
	);
}

// Elixir BUILDS, "version-otp-major", each tagged on GitHub at its date
// and built now, as a rebuild would.
function elixir(builds: [string, string][]) {
	const released = new Map(builds.map(([b, at]) => [`v${b.split("-otp-")[0]}`, at]));
	github("elixir-lang/elixir", [...released].map(([tag, at]) => [tag, at]));
	serve(
		"https://builds.hex.pm/builds/elixir/builds.txt",
		builds.map(([b]) => `v${b} abc ${hoursAgo(0)} def \n`).join(""),
	);
}

const lastModified = (at: string) => `HTTP/2 200\r\nlast-modified: ${new Date(at).toUTCString()}\r\n\r\n`;

// Lists bash BASE and its PATCHES, each patch's file dated by its
// Last-Modified. With UNPATCHED, also lists that newer version, released
// AT with no patches directory yet.
function bash(base: string, patches: [number, string][], unpatched?: [string, string]) {
	const [major, minor] = base.split(".");
	const file = (n: number) => `bash${major}${minor}-${String(n).padStart(3, "0")}`;
	let newer = "";
	if (unpatched) {
		heads.set(`https://ftp.gnu.org/gnu/bash/bash-${unpatched[0]}.tar.gz`, lastModified(unpatched[1]));
		newer = `<a href="bash-${unpatched[0]}.tar.gz">x</a>`;
	}
	serve(
		"https://ftp.gnu.org/gnu/bash/",
		`<a href="bash-5.2.tar.gz">x</a><a href="bash-${base}.tar.gz">x</a>` +
			`<a href="bash-${base}-patches/">x</a><a href="bash-6.0-rc1.tar.gz">x</a>${newer}`,
	);
	serve(
		`https://ftp.gnu.org/gnu/bash/bash-${base}-patches/`,
		patches.map(([n]) => `<a href="${file(n)}">x</a>`).join(""),
	);
	for (const [n, at] of patches)
		heads.set(`https://ftp.gnu.org/gnu/bash/bash-${base}-patches/${file(n)}`, lastModified(at));
}

const graphviz = (releases: [string, string][]) =>
	serve(
		"https://gitlab.com/api/v4/projects/4207231/releases?per_page=100",
		JSON.stringify(releases.map(([tag, at]) => ({ tag_name: tag, released_at: at, upcoming_release: false }))),
	);

const npmPnpm = (latest: string, time: Record<string, string>) =>
	serve("https://registry.npmjs.org/pnpm", JSON.stringify({ "dist-tags": { latest }, time }));

// OSV holds an advisory, withdrawn at WITHDRAWN, for the commit of each of
// REPO's tags whose version is in one of RANGES.
const covers = (repo: string, ranges: string | string[], withdrawn?: string) =>
	covered.set(repo, { ranges: [ranges].flat(), withdrawn });
// OSV holds ADVISORIES for the package NAME, each a list of what it
// affects.
const packageAdvisories = (ecosystem: string, name: string, advisories: unknown[]) =>
	packages.set(`${ecosystem} ${name}`, advisories);
// What an advisory affects: NAME over one range of EVENTS.
const affected = (ecosystem: string, name: string, events: Record<string, string>[], type = "SEMVER") => ({
	package: { ecosystem, name },
	ranges: [{ type, events }],
});

const tools = () => files.get(".tool-versions");
const env = () => files.get(".github/toolchain.env");
const pinBun = (version: string) =>
	files.set(".tool-versions", (tools() as string).replace(/bun \S+/, `bun ${version}`));

// Every pin is the newest release, published long ago.
beforeEach(() => {
	web = new Map();
	repos = new Map();
	covered = new Map();
	packages = new Map();
	asked = [];
	unreachable = new Set();
	dated = new Map();
	heads = new Map();
	reads = new Map();
	relocks = 0;
	files = new Map([
		[".tool-versions", TOOL_VERSIONS],
		[".github/toolchain.env", ENV],
		["package.json", '{\n  "name": "x",\n  "packageManager": "pnpm@12.11.2"\n}\n'],
		...Object.entries(WORKFLOWS),
	]);
	github("oven-sh/bun", [["bun-v1.4.3", OLD]]);
	otp([["29.1.2", OLD]]);
	elixir([["1.20.4-otp-29", OLD]]);
	github("hexpm/hex", [["v2.5.3", OLD]]);
	github("erlang/rebar3", [["3.27.3", OLD]]);
	github("clj-kondo/clj-kondo", [["v2026.08.04", OLD]]);
	github("plantuml/plantuml", [
		["v1.2026.8", OLD],
		["snapshot", OLD],
	]);
	bash("5.3", [
		[1, OLD],
		[2, OLD],
	]);
	graphviz([
		["16.1.0", OLD],
		["16.0.0", OLD],
	]);
	npmPnpm("12.11.2", { created: OLD, "12.11.2": OLD, "12.14.0": OLD });
	github("actions/checkout", [["v7.0.1", OLD]]);
	commit("actions/checkout", "v7.0.1", CHECKOUT);
});

// ---------------------------------------------------------------- tests

test("pins on their targets pass the check", async () => {
	const { code, out } = await toolchain("check");
	expect(code).toBe(0);
	for (const pin of [
		"Erlang/OTP 29.1.2",
		"Elixir 1.20.4",
		"bun 1.4.3",
		"Hex 2.5.3",
		"rebar3 3.27.3",
		"clj-kondo 2026.08.04",
		"PlantUML 1.2026.8",
		"GNU bash 5.3.2",
		"Graphviz 16.1.0",
		// pnpm's next-12 release is not past its latest dist-tag.
		"pnpm 12.11.2",
		"actions/checkout v7.0.1",
	])
		expect(out).toContain(`current: ${pin}\n`);
});

describe("a newer release", () => {
	test("at least 24h old is the target", async () => {
		github("oven-sh/bun", [
			["bun-v1.4.3", OLD],
			["bun-v1.4.10", hoursAgo(25)],
		]);
		expect(await toolchain("check")).toMatchObject({ code: 1 });
		expect(out.join("\n")).toContain("BLOCKED: bun is pinned to 1.4.3; the target is 1.4.10");

		const bump = await toolchain("bump");
		expect(bump).toEqual({ code: 0, out: "pre-commit: toolchain: bun 1.4.3 -> 1.4.10\n" });
		expect(tools()).toBe("erlang 29.1.2\nelixir 1.20.4\nbun 1.4.10\n");
		expect((await toolchain("check")).code).toBe(0);
	});

	test("under 24h old is not yet the target", async () => {
		github("oven-sh/bun", [
			["bun-v1.4.4", hoursAgo(23)],
			["bun-v1.4.3", OLD],
		]);
		elixir([
			["1.20.4-otp-29", OLD],
			["1.20.5-otp-29", hoursAgo(1)],
		]);
		bash("5.3", [
			[1, OLD],
			[2, OLD],
			[3, hoursAgo(2)],
		]);
		expect((await toolchain("check")).code).toBe(0);
	});

	test("of GNU bash under 24h old, not yet patched, leaves the previous version's target", async () => {
		bash(
			"5.3",
			[
				[1, OLD],
				[2, OLD],
			],
			["5.4", hoursAgo(2)],
		);
		const { code, out } = await toolchain("check");
		expect(code).toBe(0);
		expect(out).toContain("current: GNU bash 5.3.2");
	});

	test("of GNU bash 24h old, not yet patched, becomes the target", async () => {
		bash(
			"5.3",
			[
				[1, OLD],
				[2, OLD],
			],
			["5.4", OLD],
		);
		const { code, out } = await toolchain("check");
		expect(code).toBe(1);
		expect(out).toContain("BLOCKED: GNU bash is pinned to 5.3.2; the target is 5.4.0");
	});

	test("in testing is never the target", async () => {
		github("erlang/rebar3", [
			["3.27.3", OLD],
			["3.28.0-rc1", OLD],
		]);
		elixir([
			["1.20.4-otp-29", OLD],
			["1.21.0-rc.0-otp-29", OLD],
		]);
		expect((await toolchain("check")).code).toBe(0);
	});
});

describe("an advisory on the newest release 24h old", () => {
	beforeEach(() =>
		github("oven-sh/bun", [
			["bun-v1.4.3", OLD],
			["bun-v1.4.4", hoursAgo(3)],
			["bun-v1.4.5", hoursAgo(1)],
		]),
	);

	test("makes the lowest newer release it does not cover the target", async () => {
		covers("oven-sh/bun", "< 1.4.4");
		const { code, out } = await toolchain("check");
		expect(code).toBe(1);
		expect(out).toContain(
			"BLOCKED: bun is pinned to 1.4.3; the target is 1.4.4 (fixes an advisory on the newest release 24h old)",
		);
		expect((await toolchain("bump")).code).toBe(0);
		expect(tools()).toContain("\nbun 1.4.4\n");
	});

	test("never moves a newer pin down to the fix", async () => {
		pinBun("1.4.5");
		covers("oven-sh/bun", "= 1.4.3");
		const { code, out } = await toolchain("check");
		expect(code).toBe(0);
		expect(out).toContain("current: bun 1.4.5 (fixes an advisory");
	});

	test("that is withdrawn leaves the target alone", async () => {
		covers("oven-sh/bun", "< 1.4.4", "2026-01-01T00:00:00Z");
		expect((await toolchain("check")).code).toBe(0);
	});

	test("with no release that fixes it leaves the target alone, noting the advisory", async () => {
		covers("oven-sh/bun", ">= 1.0");
		const { code, out } = await toolchain("check");
		expect(code).toBe(0);
		expect(out).toContain("current: bun 1.4.3 (an advisory covers it; no release fixes it yet)");
	});

	test("is asked for by commit, of the releases the target is chosen from alone", async () => {
		pinBun("1.4.4");
		github("oven-sh/bun", [
			["bun-v1.4.2", OLD],
			["bun-v1.4.3", OLD],
			["bun-v1.4.4", hoursAgo(3)],
			["bun-v1.4.5", hoursAgo(1)],
		]);
		expect((await toolchain("check")).code).toBe(1);
		const bun = (version: string) => commitOf("oven-sh/bun", `bun-v${version}`);
		expect(asked).toContain(bun("1.4.3"));
		expect(asked).toContain(bun("1.4.4"));
		expect(asked).toContain(bun("1.4.5"));
		expect(asked).not.toContain(bun("1.4.2"));
	});
});

test("an unfixed advisory on the newest release 24h old keeps a pin it does not cover", async () => {
	github("oven-sh/bun", [
		["bun-v1.4.3", OLD],
		["bun-v1.4.4", OLD],
		["bun-v1.4.5", hoursAgo(1)],
	]);
	covers("oven-sh/bun", ">= 1.4.4");
	const { code, out } = await toolchain("check");
	expect(code).toBe(0);
	expect(out).toContain(
		"current: bun 1.4.3 (an advisory covers the newest release 24h old; no release fixes it yet)",
	);
	expect((await toolchain("bump")).code).toBe(0);
	expect(tools()).toBe(TOOL_VERSIONS);
});

describe("an unfixed advisory on the newest release 24h old moves the pin there", () => {
	test("when it covers the pin too", async () => {
		pinBun("1.4.2");
		github("oven-sh/bun", [
			["bun-v1.4.2", OLD],
			["bun-v1.4.3", OLD],
		]);
		covers("oven-sh/bun", ">= 1.0");
		const { code, out } = await toolchain("check");
		expect(code).toBe(1);
		expect(out).toContain(
			"BLOCKED: bun is pinned to 1.4.2; the target is 1.4.3 (an advisory covers it; no release fixes it yet)",
		);
	});

	test("unless a release 24h old newer than the pin is clean", async () => {
		pinBun("1.4.1");
		github("oven-sh/bun", [
			["bun-v1.4.1", OLD],
			["bun-v1.4.2", OLD],
			["bun-v1.4.3", OLD],
		]);
		covers("oven-sh/bun", ">= 1.4.3");
		const { code, out } = await toolchain("check");
		expect(code).toBe(1);
		expect(out).toContain("BLOCKED: bun is pinned to 1.4.1; the target is 1.4.2 (an advisory covers the newest");
	});

	test("unless the pin is newer", async () => {
		pinBun("1.4.4");
		github("oven-sh/bun", [
			["bun-v1.4.3", OLD],
			["bun-v1.4.4", hoursAgo(2)],
		]);
		covers("oven-sh/bun", [">= 1.4.0"]);
		const { code, out } = await toolchain("check");
		expect(code).toBe(0);
		expect(out).toContain("current: bun 1.4.4 (an advisory covers it; no release fixes it yet)");
	});

	test("when the pin is no longer a release", async () => {
		github("oven-sh/bun", [["bun-v1.4.4", OLD]]);
		covers("oven-sh/bun", ">= 1.4.4");
		let { code, out } = await toolchain("check");
		expect(code).toBe(1);
		expect(out).toContain("BLOCKED: bun is pinned to 1.4.3; the target is 1.4.4");

		pinBun("1.4.5");
		covers("oven-sh/bun", ">= 1.0");
		({ code, out } = await toolchain("check"));
		expect(code).toBe(1);
		expect(out).toContain("BLOCKED: bun is pinned to 1.4.5; the target is 1.4.4");
	});

	test("rather than to a clean release older than the pin", async () => {
		pinBun("1.4.2");
		github("oven-sh/bun", [
			["bun-v1.4.1", OLD],
			["bun-v1.4.2", OLD],
			["bun-v1.4.3", OLD],
		]);
		covers("oven-sh/bun", ">= 1.4.2");
		const { code, out } = await toolchain("check");
		expect(code).toBe(1);
		expect(out).toContain("BLOCKED: bun is pinned to 1.4.2; the target is 1.4.3");
	});

	test("unless the pin is a clean release under 24h old", async () => {
		pinBun("1.3.9");
		github("oven-sh/bun", [
			["bun-v1.3.9", hoursAgo(2)],
			["bun-v1.4.3", OLD],
		]);
		covers("oven-sh/bun", ">= 1.4.0");
		const { code, out } = await toolchain("check");
		expect(code).toBe(0);
		expect(out).toContain("current: bun 1.3.9 (an advisory covers the newest release 24h old");
	});

	test("unless a fix for the pin under 24h old is newer than it", async () => {
		pinBun("1.3.8");
		github("oven-sh/bun", [
			["bun-v1.3.8", OLD],
			["bun-v1.3.9", hoursAgo(2)],
			["bun-v1.4.2", OLD],
			["bun-v1.4.3", OLD],
		]);
		covers("oven-sh/bun", [">= 1.4.0", "< 1.3.9"]);
		const { code, out } = await toolchain("check");
		expect(code).toBe(1);
		expect(out).toContain("BLOCKED: bun is pinned to 1.3.8; the target is 1.3.9 (fixes an advisory");
	});
});

test("Erlang/OTP's advisories are asked for by the commits of its OTP- tags", async () => {
	otp([
		["29.1.2", OLD],
		["29.1.3", hoursAgo(2)],
	]);
	covers("erlang/otp", "< 29.1.3");
	const { code, out } = await toolchain("check");
	expect(code).toBe(1);
	expect(out).toContain("BLOCKED: Erlang/OTP is pinned to 29.1.2; the target is 29.1.3 (fixes an advisory");
	expect((await toolchain("bump")).code).toBe(0);
	expect(tools()).toContain("erlang 29.1.3\n");
	expect((await toolchain("check")).code).toBe(0);
});

describe("pnpm", () => {
	test("takes its advisories from OSV's for the npm package", async () => {
		npmPnpm("12.11.3", { "12.11.2": OLD, "12.11.3": hoursAgo(2) });
		packageAdvisories("npm", "pnpm", [
			{ affected: [affected("npm", "pnpm", [{ introduced: "0" }, { fixed: "12.11.3" }])] },
		]);
		const { code, out } = await toolchain("bump");
		expect(code).toBe(0);
		expect(out).toContain("pnpm 12.11.2 -> 12.11.3 (fixes an advisory");
		expect(files.get("package.json")).toContain('"packageManager": "pnpm@12.11.3"');
		expect(relocks).toBe(1);
	});

	test("a bump rewrites packageManager and re-locks pnpm", async () => {
		npmPnpm("12.14.0", { "12.11.2": OLD, "12.14.0": OLD });
		expect((await toolchain("bump")).code).toBe(0);
		expect(files.get("package.json")).toBe('{\n  "name": "x",\n  "packageManager": "pnpm@12.14.0"\n}\n');
		expect(relocks).toBe(1);
	});

	test("with no publish times fails closed", async () => {
		serve("https://registry.npmjs.org/pnpm", "{}");
		const { code, out } = await toolchain("check");
		expect(code).toBe(2);
		expect(out).toContain("pnpm: npm lists no publish times");
	});
});

describe("a pin with a checksum", () => {
	test("gets the new release's checksum", async () => {
		github("erlang/rebar3", [
			["3.27.3", OLD],
			["3.27.4", OLD],
		]);
		serve("https://github.com/erlang/rebar3/releases/download/3.27.4/rebar3", "escript");
		expect((await toolchain("bump")).code).toBe(0);
		expect(env()).toContain(`\nREBAR3_VERSION=3.27.4\nREBAR3_SHA256=${sha256("escript")}\n`);
	});

	test.each([
		["clj-kondo/clj-kondo", "v2026.09.01", "v2026.09.01/clj-kondo-2026.09.01-macos-aarch64.zip", "CLJ_KONDO"],
		["plantuml/plantuml", "v1.2026.9", "v1.2026.9/native-plantuml-macos-arm64-1.2026.9.zip", "PLANTUML"],
	])("checksums %s's macOS arm64 download", async (repo, tag, path, key) => {
		github(repo, [[tag, OLD]]);
		serve(`https://github.com/${repo}/releases/download/${path}`, "zip");
		expect((await toolchain("bump")).code).toBe(0);
		expect(env()).toContain(`\n${key}_VERSION=${tag.slice(1)}\n${key}_SHA256=${sha256("zip")}\n`);
	});

	test("whose download fails leaves the pin, saying why", async () => {
		github("erlang/rebar3", [["3.27.4", OLD]]);
		const { code, out } = await toolchain("bump");
		expect(code).toBe(2);
		expect(out).toContain("pre-commit: scripts/toolchain.ts: could not move rebar3 to 3.27.4: ");
		expect(out).toContain("3.27.4/rebar3: curl: (22) 404");
		expect(env()).toContain("REBAR3_VERSION=3.27.3\n");
	});
});

test("GNU bash's checksum covers the release and its patches in order", async () => {
	bash("5.3", [
		[1, OLD],
		[2, OLD],
		[3, OLD],
	]);
	const bodies: [string, string][] = [
		["bash-5.3.tar.gz", "tar"],
		["bash-5.3-patches/bash53-001", "p1"],
		["bash-5.3-patches/bash53-002", "p2"],
		["bash-5.3-patches/bash53-003", "p3"],
	];
	for (const [file, body] of bodies) serve(`https://ftp.gnu.org/gnu/bash/${file}`, body);
	expect((await toolchain("bump")).code).toBe(0);
	expect(env()).toContain(`\nGNU_BASH_VERSION=5.3.3\nGNU_BASH_SHA256=${sha256("tarp1p2p3")}\n`);
});

test("Graphviz follows its GitLab releases and checksums the source tarball", async () => {
	graphviz([
		["16.2.0", hoursAgo(2)],
		["16.1.1", OLD],
		["16.1.0", OLD],
	]);
	serve(
		"https://gitlab.com/api/v4/projects/4207231/packages/generic/graphviz-releases/16.1.1/graphviz-16.1.1.tar.xz",
		"source",
	);
	const { code, out } = await toolchain("check");
	expect(code).toBe(1);
	expect(out).toContain("BLOCKED: Graphviz is pinned to 16.1.0; the target is 16.1.1");
	expect((await toolchain("bump")).code).toBe(0);
	expect(env()).toContain(`\nGRAPHVIZ_VERSION=16.1.1\nGRAPHVIZ_SHA256=${sha256("source")}\n`);
});

test("OTP counts a release 24h old once both runners have its build", async () => {
	otp(
		[
			["29.1.2", OLD],
			["29.1.3", OLD],
		],
		["29.1.2"],
	);
	expect((await toolchain("check")).code).toBe(0);

	otp([
		["29.1.2", OLD],
		["29.1.3", hoursAgo(2)],
	]);
	expect((await toolchain("check")).code).toBe(0);

	otp([
		["29.1.2", OLD],
		["29.1.3", OLD],
	]);
	expect((await toolchain("check")).code).toBe(1);
});

test("OTP stays on a major Elixir has no release 24h old built for", async () => {
	otp([
		["29.1.2", OLD],
		["30.0", OLD],
	]);
	elixir([
		["1.20.4-otp-29", OLD],
		["1.20.5-otp-30", hoursAgo(2)],
	]);
	const { code, out } = await toolchain("check");
	expect(code).toBe(0);
	expect(out).toContain("current: Erlang/OTP 29.1.2");
});

test("Elixir follows the OTP major it moves to", async () => {
	otp([
		["29.1.2", OLD],
		["30.0", OLD],
		["30.0-rc1", OLD],
	]);
	elixir([
		["1.20.4-otp-29", OLD],
		["1.20.4-otp-30", OLD],
		["1.21.0-otp-29", OLD],
	]);
	const { code, out } = await toolchain("bump");
	expect(code).toBe(0);
	expect(out).toContain("toolchain: Erlang/OTP 29.1.2 -> 30.0");
	expect(tools()).toBe("erlang 30.0\nelixir 1.20.4\nbun 1.4.3\n");
	expect((await toolchain("check")).code).toBe(0);
});

describe("a workflow action", () => {
	test("moves to its newest release's commit in every workflow and the toolchain action", async () => {
		github("actions/checkout", [
			["v7.0.1", OLD],
			["v6.9.0", OLD],
			["v7.1.0", OLD],
		]);
		commit("actions/checkout", "v7.1.0", CHECKOUT_NEXT);
		const { code, out } = await toolchain("check");
		expect(code).toBe(1);
		expect(out).toContain("BLOCKED: actions/checkout is pinned to v7.0.1; the target is v7.1.0");
		expect((await toolchain("bump")).code).toBe(0);
		for (const file of Object.keys(WORKFLOWS))
			expect(files.get(file)).toContain(`uses: actions/checkout@${CHECKOUT_NEXT} # v7.1.0\n`);
		expect(files.get(".github/workflows/ci.yml")).toContain("- uses: ./.github/actions/local\n");
	});

	test("pinned to a commit other than its tag's blocks, and the bump repins it", async () => {
		commit("actions/checkout", "v7.0.1", CHECKOUT_NEXT);
		const { code, out } = await toolchain("check");
		expect(code).toBe(1);
		expect(out).toContain(`BLOCKED: actions/checkout v7.0.1: ${CHECKOUT} is not v7.0.1's commit ${CHECKOUT_NEXT}`);
		expect((await toolchain("bump")).code).toBe(0);
		expect((await toolchain("check")).code).toBe(0);
	});

	test("takes its advisories from OSV's for the GitHub Actions package", async () => {
		github("actions/checkout", [
			["v7.0.1", OLD],
			["v7.0.2", hoursAgo(1)],
		]);
		commit("actions/checkout", "v7.0.2", CHECKOUT_NEXT);
		packageAdvisories("GitHub Actions", "actions/checkout", [
			{ affected: [affected("GitHub Actions", "actions/checkout", [{ introduced: "0" }, { fixed: "7.0.2" }])] },
		]);
		const { code, out } = await toolchain("check");
		expect(code).toBe(1);
		expect(out).toContain("the target is v7.0.2 (fixes an advisory");
	});

	test.each([
		"actions/checkout@v7",
		`actions/checkout@${"c".repeat(40)}`,
		`actions/checkout@${CHECKOUT} # main`,
	])("without a commit and tag pin fails closed (%s)", async (uses) => {
		files.set(".github/workflows/ci.yml", `    - uses: ${uses}\n`);
		const { code, out } = await toolchain("check");
		expect(code).toBe(2);
		expect(out).toContain("each remote action needs one `owner/repo@<sha> # <tag>` pin");
		expect(out).toContain(`.github/workflows/ci.yml: ${uses}`);
	});

	test("pinned two ways fails closed", async () => {
		files.set(".github/workflows/audit.yml", `    - uses: actions/checkout@${CHECKOUT_NEXT} # v7.0.1\n`);
		const { code, out } = await toolchain("check");
		expect(code).toBe(2);
		expect(out).toContain(".github/workflows/audit.yml: actions/checkout pinned two ways");
	});
});

describe("fails closed", () => {
	test("on a feed it cannot read, changing nothing", async () => {
		web.delete("https://builds.hex.pm/builds/elixir/builds.txt");
		for (const mode of ["check", "bump"]) {
			const { code, out } = await toolchain(mode);
			expect(code).toBe(2);
			expect(out).toContain("builds.hex.pm/builds/elixir/builds.txt: curl: (22) 404");
			expect(out).toContain(`${mode === "bump" ? "pre-commit: " : ""}scripts/toolchain.ts: `);
			expect(out).toContain("cannot check the toolchain");
		}
		expect(env()).toBe(ENV);
		expect(tools()).toBe(TOOL_VERSIONS);
	});

	test.each(['{"vulns": "none"}', "null", "not json"])("on an advisory feed it cannot read (%s)", async (body) => {
		serve(OSV, body);
		const { code, out } = await toolchain("check");
		expect(code).toBe(2);
		expect(out).toContain("cannot check the toolchain");
	});

	test.each([
		[".tool-versions", "erlang 29.1.2\nbun 1.4.3\n", ".tool-versions: no elixir"],
		["package.json", "{}", "package.json: no pnpm packageManager"],
		[".github/toolchain.env", undefined, ".github/toolchain.env: cannot read"],
	])("on a pin file that lacks a pin (%s)", async (path, body, why) => {
		if (body === undefined) files.delete(path);
		else files.set(path, body);
		const { code, out } = await toolchain("check");
		expect(code).toBe(2);
		expect(out).toContain(why);
	});

	test("on a release without a readable date", async () => {
		github("hexpm/hex", [["v2.5.3", "soon"]]);
		const { code, out } = await toolchain("check");
		expect(code).toBe(2);
		expect(out).toContain("hexpm/hex v2.5.3: no readable date");
	});

	test("on a source with no release 24h old", async () => {
		github("hexpm/hex", [["v2.5.3", hoursAgo(1)]]);
		const { code, out } = await toolchain("check");
		expect(code).toBe(2);
		expect(out).toContain("Hex: no release is 24h old");
	});

	test("on an unknown mode", async () => {
		expect(await toolchain("fix")).toEqual({ code: 2, out: "usage: bun scripts/toolchain.ts check|bump\n" });
	});
});

test("a pin on a release under 24h old is moved back to the target", async () => {
	github("oven-sh/bun", [
		["bun-v1.4.3", OLD],
		["bun-v1.4.4", hoursAgo(2)],
	]);
	pinBun("1.4.4");
	const { code, out } = await toolchain("check");
	expect(code).toBe(1);
	expect(out).toContain("BLOCKED: bun is pinned to 1.4.4; the target is 1.4.3");
	expect((await toolchain("bump")).code).toBe(0);
	expect(tools()).toContain("\nbun 1.4.3\n");
});

describe("a repository's tags", () => {
	test("that git cannot read fail closed", async () => {
		unreachable.add("oven-sh/bun");
		for (const mode of ["check", "bump"]) {
			const { code, out } = await toolchain(mode);
			expect(code).toBe(2);
			expect(out).toContain("oven-sh/bun tags: fatal: unable to access — cannot check the toolchain.");
		}
		expect(tools()).toBe(TOOL_VERSIONS);
	});

	test("with no release among them fail closed", async () => {
		github("oven-sh/bun", [["canary", OLD]]);
		const { code, out } = await toolchain("check");
		expect(code).toBe(2);
		expect(out).toContain("oven-sh/bun: no tag matches /^bun-v(\\d+\\.\\d+\\.\\d+)$/ — cannot check the toolchain.");
	});

	test("are dated only for the newest 40 releases", async () => {
		const releases: Rel[] = Array.from({ length: 45 }, (_, i) => [`bun-v1.4.${i}`, OLD]);
		github("oven-sh/bun", [...releases, ["canary", OLD]]);
		pinBun("1.4.44");
		expect((await toolchain("check")).code).toBe(0);
		const tags = dated.get("oven-sh/bun") as string[];
		expect(tags).toHaveLength(40);
		expect(tags[0]).toBe("bun-v1.4.44");
		expect(tags).toContain("bun-v1.4.5");
		expect(tags).not.toContain("bun-v1.4.4");
	});

	test("that are annotated give their commits, not the tags' own ids", async () => {
		(repos.get("actions/checkout")?.get("v7.0.1") as Tag).object = "f".repeat(40);
		expect((await toolchain("check")).code).toBe(0);
	});
});

test("an action's moving major tag is no release", async () => {
	github("actions/checkout", [
		["v7.0.1", OLD],
		["v7", OLD],
		["v8", OLD],
	]);
	const { code, out } = await toolchain("check");
	expect(code).toBe(0);
	expect(out).toContain("current: actions/checkout v7.0.1\n");
});

describe("OSV's advisories for a package", () => {
	const fixed = (advisory: unknown) => {
		npmPnpm("12.11.3", { "12.11.2": OLD, "12.11.3": hoursAgo(2) });
		packageAdvisories("npm", "pnpm", [advisory]);
	};
	const fixes = async () => (await toolchain("check")).out.includes("the target is 12.11.3 (fixes an advisory");

	test.each([
		["from a version to its fix", [{ introduced: "12.0.0" }, { fixed: "12.11.3" }]],
		["up to the last version affected", [{ introduced: "0" }, { last_affected: "12.11.2" }]],
		["in the second of two ranges", [{ introduced: "1.0.0" }, { fixed: "2.0.0" }, { introduced: "12.11.0" }, { fixed: "12.11.3" }]],
		["with an ecosystem's own versions", [{ introduced: "0" }, { fixed: "12.11.3" }], "ECOSYSTEM"],
	])("cover a range %s", async (_, events, type = "SEMVER") => {
		fixed({ affected: [affected("npm", "pnpm", events as Record<string, string>[], type)] });
		expect(await fixes()).toBe(true);
	});

	test("cover each version one lists without a range", async () => {
		fixed({ affected: [{ package: { ecosystem: "npm", name: "pnpm" }, versions: ["12.11.1", "12.11.2"] }] });
		expect(await fixes()).toBe(true);
	});

	test("cover every release from a version one names no fix for", async () => {
		fixed({ affected: [affected("npm", "pnpm", [{ introduced: "12.0.0" }])] });
		const { code, out } = await toolchain("check");
		expect(code).toBe(0);
		expect(out).toContain("current: pnpm 12.11.2 (an advisory covers");
	});

	test.each([
		["outside its ranges", { affected: [affected("npm", "pnpm", [{ introduced: "0" }, { fixed: "12.11.2" }])] }],
		["of a fixed range's later, unrelated start", { affected: [affected("npm", "pnpm", [{ introduced: "1.0.0" }, { fixed: "2.0.0" }])] }],
		["for another package", { affected: [affected("npm", "pnpm-lite", [{ introduced: "0" }, { fixed: "12.11.3" }])] }],
		["for another ecosystem's package of its name", { affected: [affected("PyPI", "pnpm", [{ introduced: "0" }, { fixed: "12.11.3" }])] }],
		["by a range of commits", { affected: [affected("npm", "pnpm", [{ introduced: "0" }, { fixed: "12.11.3" }], "GIT")] }],
		["once withdrawn", { withdrawn: "2026-01-01T00:00:00Z", affected: [affected("npm", "pnpm", [{ introduced: "0" }, { fixed: "12.11.3" }])] }],
		["that names nothing affected", {}],
	])("leave alone a release %s", async (_, advisory) => {
		fixed(advisory);
		const { code, out } = await toolchain("check");
		expect(code).toBe(0);
		expect(out).toContain("current: pnpm 12.11.2\n");
	});

	test("are read from every page of a long answer", async () => {
		npmPnpm("12.11.3", { "12.11.2": OLD, "12.11.3": hoursAgo(2) });
		const bodies: string[] = [];
		const fetch = io.fetch;
		try {
			io.fetch = async (url, opts = {}) => {
				if (url !== OSV || !opts.body?.includes('"pnpm"')) return fetch(url, opts);
				bodies.push(opts.body);
				const page = JSON.parse(opts.body).page_token;
				return new TextEncoder().encode(
					JSON.stringify(
						page === undefined
							? { vulns: [], next_page_token: "p2" }
							: { vulns: [{ affected: [affected("npm", "pnpm", [{ introduced: "0" }, { fixed: "12.11.3" }])] }] },
					),
				);
			};
			expect(await fixes()).toBe(true);
		} finally {
			io.fetch = fetch;
		}
		expect(bodies.map((b) => JSON.parse(b))).toEqual([
			{ package: { ecosystem: "npm", name: "pnpm" } },
			{ package: { ecosystem: "npm", name: "pnpm" }, page_token: "p2" },
		]);
	});
});

test("Erlang and Elixir build lists and tags are fetched once per run", async () => {
	expect((await toolchain("check")).code).toBe(0);
	expect(reads.get("https://builds.hex.pm/builds/elixir/builds.txt")).toBe(1);
	expect(reads.get("tags elixir-lang/elixir")).toBe(1);
});

// ------------------------------------------------------- pure functions

describe("compare", () => {
	test.each([
		["1.2.3", "1.2.3", 0],
		["v1.2.3", "1.2.3", 0],
		["1.2", "1.2.0", 0],
		["1.10.0", "1.9.9", 1],
		["1.2.3-rc1", "1.2.3", -1],
		["1.2.3", "1.2.3-rc1", 1],
		["1.2.3-rc1", "1.2.3-rc2", -1],
		["29.1.2.1", "29.1.2", 1],
	])("%s against %s", (a, b, sign) => {
		expect(Math.sign(compare(a, b))).toBe(sign);
	});
});

describe("inRange", () => {
	test.each([
		["1.4.3", ">= 1.0, < 1.4.4", true],
		["1.4.4", ">= 1.0, < 1.4.4", false],
		["0.9.0", ">= 1.0 and < 1.4.4", false],
		["2.0.0", "<= 2.0.0", true],
		["2.0.1", "≤ 2.0.0", false],
		["2.0.0", "> 2.0.0", false],
		["1.5.0", ">=1.0 <2.0", true],
		["1.4.3", "= 1.4.3", true],
		["1.4.3", "1.4.3", true],
		["1.4.3", "≥ v1.4.0", true],
		["1.4.3", "any", false],
	])("%s in %s", (version, range, inside) => {
		expect(inRange(version, range)).toBe(inside);
	});
});

describe("judged", () => {
	const rel = (version: string, hours: number) => ({ version, date: new Date(NOW - hours * 3_600_000) });

	test("is the newest release 24h old and each one not older than it or than the pin", () => {
		const releases = [rel("1.0.0", 100), rel("1.1.0", 90), rel("1.2.0", 30), rel("1.3.0", 2)];
		expect(judged(releases, "1.1.0", NOW)).toEqual(["1.1.0", "1.2.0", "1.3.0"]);
		expect(judged(releases, "1.3.0", NOW)).toEqual(["1.2.0", "1.3.0"]);
		expect(judged(releases, "2.0.0", NOW)).toEqual(["1.2.0", "1.3.0"]);
	});

	test("with no release 24h old is each one not older than the pin", () => {
		expect(judged([rel("1.0.0", 2), rel("1.1.0", 1)], "1.1.0", NOW)).toEqual(["1.1.0"]);
	});
});

describe("target", () => {
	const rel = (version: string, hours: number) => ({ version, date: new Date(NOW - hours * 3_600_000) });

	test("is null when no release is 24h old", () => {
		expect(target([rel("1.0.0", 2)], [], "1.0.0", NOW)).toBeNull();
	});

	test("is the newest release 24h old", () => {
		expect(target([rel("1.0.0", 100), rel("1.1.0", 30), rel("1.2.0", 2)], [], "1.0.0", NOW)).toEqual({
			kind: "mature",
			version: "1.1.0",
		});
	});
});
