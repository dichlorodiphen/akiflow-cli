import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeAkiflowServer } from "./helpers/fake-server";
import { loadAllFixtures } from "./helpers/load-fixtures";
import { spawnCli } from "./helpers/spawn-cli";
import { makeTestEnv } from "./helpers/test-env";

let server: FakeAkiflowServer;
let env: ReturnType<typeof makeTestEnv>;

beforeEach(async () => {
	server = new FakeAkiflowServer();
	await server.start();
	loadAllFixtures(server);
	env = makeTestEnv(server.url);
});
afterEach(async () => {
	await server.stop();
	env.cleanup();
});

describe("af refresh (BDD)", () => {
	test("--rebuild syncs every resource and cal reads the published calendar", async () => {
		const result = await spawnCli(["refresh", "--rebuild", "--json"], {
			env: env.env,
		});
		expect(result.exitCode).toBe(0);
		const report = JSON.parse(result.stdout);
		expect(report.mode).toBe("rebuild");
		expect(report.summary).toHaveProperty("tasks");
		const resources = [
			"tasks",
			"events",
			"time_slots",
			"labels",
			"tags",
			"calendars",
			"accounts",
			"contacts",
		];
		for (const resource of resources) {
			expect(report.summary).toHaveProperty(resource);
		}
		expect(
			server.requests.map((request) => request.url.pathname).sort(),
		).toEqual(
			resources
				.map((resource) =>
					resource === "accounts" ? "/v6/accounts" : `/v5/${resource}`,
				)
				.sort(),
		);

		const calendar = await spawnCli(["cal", "--date", "2026-05-21", "--json"], {
			env: env.env,
		});
		expect(calendar.exitCode).toBe(0);
		const view = JSON.parse(calendar.stdout);
		expect(view.result).toContainEqual(
			expect.objectContaining({
				id: "event-meeting-1",
				title: "Standup with Pat",
				account: "test@example.com",
			}),
		);
		expect(view.warnings ?? []).toEqual([]);
		expect(server.requests).toHaveLength(resources.length);
	});
});
