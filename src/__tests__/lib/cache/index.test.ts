import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiResponse } from "../../../lib/api/types";
import { readResource, rebuild, refresh } from "../../../lib/cache";
import { readTokens, writeTokens } from "../../../lib/cache/tokens";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "af-cache-idx-test-"));
	process.env.AF_CACHE_DIR = dir;
	process.env.AF_NO_AUTO_SYNC = "1";
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	delete process.env.AF_CACHE_DIR;
	delete process.env.AF_NO_AUTO_SYNC;
});

// Fake client that returns one record per resource with the given id prefix.
function fakeClient() {
	return {
		get: async <T>(path: string): Promise<ApiResponse<T[]>> => {
			const resource = path.split("/").at(-1);
			return {
				success: true,
				message: null,
				data: [
					{ id: `${resource}-1`, deleted_at: null, status: 2 } as unknown as T,
				],
				sync_token: `token-${resource}`,
				has_next_page: false,
			};
		},
	};
}

describe("rebuild", () => {
	test("rebuild recovers a corrupt pointer without reading replaced observations", async () => {
		writeFileSync(join(dir, "current"), "not-a-generation");
		writeFileSync(join(dir, "tokens.json"), "malformed legacy tokens");
		writeFileSync(join(dir, "pending-tasks.json"), "preserved intent");
		await rebuild(fakeClient());
		expect((await readResource(fakeClient(), "tasks"))[0]?.id).toBe("tasks-1");
		expect(readFileSync(join(dir, "pending-tasks.json"), "utf8")).toBe(
			"preserved intent",
		);
	});
	test("failed rebuild retains the previous pointer and local journals", async () => {
		await rebuild(fakeClient());
		const before = readFileSync(join(dir, "current"), "utf8");
		const failing = {
			get: async <T>(): Promise<ApiResponse<T[]>> => {
				throw new Error("offline");
			},
		};
		await expect(rebuild(failing)).rejects.toThrow("offline");
		expect(readFileSync(join(dir, "current"), "utf8")).toBe(before);
		expect((await readResource(fakeClient(), "tasks"))[0]?.id).toBe("tasks-1");
	});

	test("creates all 8 resource JSONLs + tokens.json with last_full_sync_at", async () => {
		const summary = await rebuild(fakeClient());
		for (const res of [
			"tasks",
			"events",
			"time_slots",
			"labels",
			"tags",
			"calendars",
			"accounts",
			"contacts",
		]) {
			expect(
				existsSync(
					join(
						dir,
						readFileSync(join(dir, "current"), "utf8").trim(),
						`${res}.jsonl`,
					),
				),
			).toBe(true);
			expect(summary[res as keyof typeof summary].upserted).toBe(1);
		}
		expect(
			existsSync(
				join(
					dir,
					readFileSync(join(dir, "current"), "utf8").trim(),
					"tokens.json",
				),
			),
		).toBe(true);
	});
});

describe("refresh", () => {
	test("replaces legacy accounts without passing their cursor to v6", async () => {
		writeFileSync(join(dir, "accounts.jsonl"), '{"id":"legacy-account"}\n');
		await writeTokens({ accounts: "v5-cursor", tasks: "existing-task-cursor" });
		const requests = new Map<string, string | undefined>();
		const delegate = fakeClient();
		const client = {
			get<T>(path: string, params: { sync_token?: string }) {
				requests.set(path, params.sync_token);
				return delegate.get<T>(path);
			},
		};

		await refresh(client);
		expect(requests.get("/v5/tasks")).toBe("existing-task-cursor");
		expect(requests.has("/v6/accounts")).toBe(true);
		expect(requests.get("/v6/accounts")).toBeUndefined();
		expect(
			(await readResource(client, "accounts")).map((row) => row.id),
		).toEqual(["accounts-1"]);
		expect((await readTokens()).accounts_api_version).toBe(6);

		await refresh(client);
		expect(requests.get("/v6/accounts")).toBe("token-accounts");
	});
});

describe("readResource", () => {
	test("returns parsed records for a resource", async () => {
		await rebuild(fakeClient());
		const tasks = await readResource(fakeClient(), "tasks");
		expect(tasks.length).toBe(1);
		expect(tasks[0]?.id).toBe("tasks-1");
	});
});

test("snapshotResources refreshes once and captures per-resource freshness with one generation", async () => {
	process.env.AF_NO_AUTO_SYNC = "";
	const calls: string[] = [];
	const delegate = fakeClient();
	const client = {
		get: async <T>(path: string) => {
			calls.push(path);
			return delegate.get<T>(path);
		},
	};
	const { snapshotResources } = await import("../../../lib/cache");
	const snapshot = await snapshotResources(client, [
		"events",
		"time_slots",
		"tasks",
		"calendars",
	]);
	expect(calls).toHaveLength(8);
	expect(snapshot.generation).toBe(
		readFileSync(join(dir, "current"), "utf8").trim(),
	);
	const tokens = JSON.parse(
		readFileSync(join(dir, snapshot.generation!, "tokens.json"), "utf8"),
	);
	for (const resource of [
		"events",
		"time_slots",
		"tasks",
		"calendars",
	] as const) {
		expect(snapshot.data[resource][0]?.id).toBe(`${resource}-1`);
		expect(snapshot.observedAt[resource]).toBe(
			tokens.last_success_at[resource],
		);
	}
	await snapshotResources(client, ["events", "tasks"]);
	expect(calls).toHaveLength(8);
});

test("snapshotResources does not mix resource generations during competing publication", async () => {
	const { snapshotResources, upsertResourceRecords } = await import(
		"../../../lib/cache"
	);
	await rebuild(fakeClient());
	const first = snapshotResources(fakeClient(), ["events", "tasks"]);
	await upsertResourceRecords("events", [{ id: "event-new" }]);
	const snapshot = await first;
	expect(snapshot.data.events.map((e) => e.id)).toEqual(["events-1"]);
	expect(snapshot.data.tasks.map((t) => t.id)).toEqual(["tasks-1"]);
	expect(snapshot.generation).not.toBe(
		readFileSync(join(dir, "current"), "utf8").trim(),
	);
});
