import { expect, test } from "bun:test";
import { verdict } from "./hex-audit";

test("passes a clean audit", () => {
	expect(verdict("", 0)).toEqual({ code: 0 });
});

test("fails when mix hex.audit fails", () => {
	expect(verdict("", 1)).toEqual({ code: 1 });
	expect(verdict("", null)).toEqual({ code: 1 });
});

test("fails a passing audit when Hex could not fetch a record", () => {
	const { code, why } = verdict("Failed to fetch record for bandit from registry (using cache instead)\n", 0);
	expect(code).toBe(1);
	expect(why).toContain("the audit is incomplete");
});

test("fails an audit when Hex could not update the registry's key lists, whether it went on or stopped", () => {
	for (const [stderr, exit] of [
		["Failed to update the registry key lists of repository hexpm. Hex continues with the key lists it has.\n", 0],
		["** (Mix) Failed to update the registry key lists of repository hexpm: key_list_unavailable\n", 1],
	] as const) {
		const { code, why } = verdict(stderr, exit);
		expect(code).toBe(1);
		expect(why).toContain("the audit is incomplete");
	}
});
