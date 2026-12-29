import { isolateTaskCache } from "./task-test-cache";

isolateTaskCache();

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createEventCommand,
	createSlotCommand,
	createTaskCommand,
} from "../../commands/create";
import * as storage from "../../lib/auth/storage";
import * as cache from "../../lib/cache";
import { expectReceiptOnlyCommandFailure } from "../helpers/receipt-only-command";

const mockCredentials = {
	token: "test-jwt-token",
	clientId: "test-client-id-12345",
	expiryTimestamp: Date.now() + 86400000,
};

describe("create command", () => {
	let fetchSpy: ReturnType<typeof spyOn>;
	let loadCredentialsSpy: ReturnType<typeof spyOn>;
	let readResourceSpy: ReturnType<typeof spyOn>;
	let writeFileSpy: ReturnType<typeof spyOn>;

	beforeEach(() => {
		fetchSpy = spyOn(globalThis, "fetch");
		loadCredentialsSpy = spyOn(storage, "loadCredentials").mockResolvedValue(
			mockCredentials,
		);
		readResourceSpy = spyOn(cache, "readResource");
		writeFileSpy = spyOn(fs, "writeFile").mockResolvedValue(undefined as any);
	});

	afterEach(() => {
		fetchSpy.mockRestore();
		loadCredentialsSpy.mockRestore();
		readResourceSpy.mockRestore();
		writeFileSpy.mockRestore();
	});

	it("creates an all-day date span with inclusive Akiflow end and no timed wire fields", async () => {
		readResourceSpy.mockResolvedValue([
			{
				id: "cal-day",
				akiflow_account_id: "account",
				connector_id: "google",
				origin_id: "owner@example.com",
				akiflow_primary: true,
				primary: true,
				read_only: false,
				hidden_at: null,
				deleted_at: null,
			},
		] as any);
		fetchSpy.mockImplementation(
			async (_url: string | URL | Request, options?: RequestInit) =>
				new Response(
					JSON.stringify({
						success: true,
						data: JSON.parse(options?.body as string).map((op: any) => ({
							...op,
							status: "succeeded",
						})),
					}),
					{ status: 200 },
				),
		);
		const output = spyOn(console, "log").mockImplementation(() => {});
		try {
			await createEventCommand.run!({
				args: {
					title: "Date fixture",
					date: "2026-03-08",
					"all-day": true,
					"end-date": "2026-03-11",
					timezone: "Pacific/Kiritimati",
					json: true,
					_: [],
				},
				rawArgs: [],
			} as any);
			const op = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)[0];
			expect(op.payload.event.start_date).toBe("2026-03-08");
			expect(op.payload.event.end_date).toBe("2026-03-10");
			expect(Object.hasOwn(op.payload.event, "start_time")).toBe(false);
			expect(Object.hasOwn(op.payload.event, "end_time")).toBe(false);
			expect(op.payload.send_updates).toBe(false);
		} finally {
			output.mockRestore();
		}
	});

	it("verifies a pending all-day operation by fresh observation without replay", async () => {
		readResourceSpy.mockResolvedValue([
			{
				id: "cal-day",
				akiflow_account_id: "account",
				connector_id: "google",
				origin_id: "owner@example.com",
				akiflow_primary: true,
				primary: true,
				read_only: false,
				hidden_at: null,
				deleted_at: null,
			},
		] as any);
		let saved: any;
		fetchSpy.mockImplementation(
			async (_url: string | URL | Request, options?: RequestInit) => {
				if (options?.method === "POST") {
					saved = JSON.parse(options.body as string)[0];
					return new Response(
						JSON.stringify({
							success: true,
							data: [{ ...saved, status: "pending", result: {} }],
						}),
						{ status: 200 },
					);
				}
				return new Response(
					JSON.stringify({
						success: true,
						data: [
							{
								id: saved.event_id,
								...saved.payload.event,
								start_datetime_tz: null,
								start_time: null,
								end_time: null,
								end_datetime_tz: null,
								description: null,
								content: {},
								read_only: false,
							},
						],
						has_next_page: false,
					}),
					{ status: 200 },
				);
			},
		);
		const output = spyOn(console, "log").mockImplementation(() => {});
		try {
			await createEventCommand.run!({
				args: {
					title: "Pending fixture",
					date: "2026-11-01",
					"all-day": true,
					verify: true,
					json: true,
					_: [],
				},
				rawArgs: [],
			} as any);
			expect(
				fetchSpy.mock.calls.filter(
					(call: unknown[]) =>
						(call[1] as RequestInit | undefined)?.method === "POST",
				),
			).toHaveLength(1);
			expect(JSON.parse(output.mock.calls[0]?.[0] as string).status).toBe(
				"verified",
			);
		} finally {
			output.mockRestore();
		}
	});

	it("creates a task slot and linked child tasks", async () => {
		// given
		const consoleLogSpy = spyOn(console, "log");
		readResourceSpy.mockResolvedValue([
			{
				id: "cal-123",
				akiflow_account_id: "akiflow-account-1",
				akiflow_primary: true,
				primary: true,
				connector_id: "google",
				origin_id: "person@example.com",
				origin_account_id: "google-account-1",
				title: "Personal",
				color: "#7986cb",
				read_only: false,
				hidden_at: null,
				deleted_at: null,
			},
		] as any);
		fetchSpy.mockImplementation(
			async (_url: string | URL | Request, options?: RequestInit) => {
				const data = JSON.parse(options?.body as string);
				return new Response(JSON.stringify({ success: true, data }), {
					status: 200,
				});
			},
		);

		// when
		await createSlotCommand.run!({
			args: {
				title: "Planning block",
				date: "2026-06-20",
				at: "09:00",
				duration: "1h",
				description: "Deep work",
				task: ["Draft", "Review"],
				"task-duration": "30m",
				json: false,
				_: [],
			},
			rawArgs: [],
		} as any);

		// then
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(fetchSpy.mock.calls[0]?.[0]).toBe(
			"https://api.akiflow.com/v5/time_slots",
		);
		expect(fetchSpy.mock.calls[1]?.[0]).toBe(
			"https://api.akiflow.com/v5/tasks",
		);

		const slotPayload = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string);
		expect(slotPayload[0].calendar_id).toBe("cal-123");
		expect(slotPayload[0].title).toBe("Planning block");
		expect(slotPayload[0].description).toBe("Deep work");

		const taskPayload = JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string);
		expect(taskPayload).toHaveLength(2);
		expect(taskPayload.map((t: { title: string }) => t.title)).toEqual([
			"Draft",
			"Review",
		]);
		expect(
			taskPayload.map((t: { time_slot_id: string }) => t.time_slot_id),
		).toEqual([slotPayload[0].id, slotPayload[0].id]);
		expect(taskPayload.map((t: { duration: number }) => t.duration)).toEqual([
			1800, 1800,
		]);
		expect(consoleLogSpy).toHaveBeenCalledWith(
			expect.stringContaining("Operation accepted"),
		);

		consoleLogSpy.mockRestore();
	});

	it("creates a timed Google calendar event through a v5 event operation", async () => {
		// given
		const consoleLogSpy = spyOn(console, "log");
		const expectedStart = new Date(2026, 5, 20, 9, 0).toISOString();
		const expectedEnd = new Date(2026, 5, 20, 9, 45).toISOString();
		const expectedTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
		readResourceSpy.mockResolvedValue([
			{
				id: "cal-123",
				user_id: 1,
				akiflow_account_id: "akiflow-account-1",
				akiflow_primary: true,
				primary: true,
				connector_id: "google",
				origin_id: "person@example.com",
				origin_account_id: "google-account-1",
				title: "Personal",
				description: null,
				timezone: "America/Los_Angeles",
				color: "#7986cb",
				icon: null,
				read_only: false,
				hidden_at: null,
				url: null,
				sync_status: null,
				last_synced_at: null,
				clear_job_id: null,
				settings: {},
				content: {},
				data: {},
				fingerprints: {},
				etag: null,
				global_created_at: "2026-06-19T00:00:00.000Z",
				global_updated_at: "2026-06-19T00:00:00.000Z",
				deleted_at: null,
			},
		] as any);
		fetchSpy.mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					success: true,
					message: null,
					data: [
						{
							id: "event-123",
							title: "Standup",
							calendar_id: "cal-123",
							start_time: expectedStart,
							end_time: expectedEnd,
							start_datetime_tz: expectedTimezone,
							status: "confirmed",
							description: "Discuss launch",
							content: { sendUpdates: "all", location: "Office" },
							global_created_at: null,
							global_updated_at: "2026-06-19T22:42:58.271Z",
							deleted_at: null,
						},
					],
				}),
				{ status: 200 },
			),
		);

		// when
		await expectReceiptOnlyCommandFailure(() =>
			createEventCommand.run!({
				args: {
					title: "Standup",
					date: "2026-06-20",
					at: "09:00",
					duration: "45m",
					description: "Discuss launch",
					location: "Office",
					json: false,
					_: [],
				},
				rawArgs: [],
			} as any),
		);

		// then
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(fetchSpy.mock.calls[0]?.[0]).toBe(
			"https://api.akiflow.com/v5/event_operations",
		);
		expect(fetchSpy.mock.calls[0]?.[1]).toEqual(
			expect.objectContaining({
				method: "POST",
				headers: expect.objectContaining({
					"Content-Type": "application/json",
				}),
			}),
		);

		const operations = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string);
		expect(operations).toHaveLength(1);
		expect(operations[0]).toEqual(
			expect.objectContaining({
				connector_id: "google",
				account_id: "akiflow-account-1",
				calendar_id: "cal-123",
				operation: "create",
				payload: {
					event: {
						title: "Standup",
						description: "Discuss launch",
						start_time: expectedStart,
						end_time: expectedEnd,
						start_datetime_tz: expectedTimezone,
						location: "Office",
					},
					send_updates: false,
				},
			}),
		);
		expect(typeof operations[0].id).toBe("string");
		expect(typeof operations[0].global_updated_at).toBe("string");
		expect(consoleLogSpy).not.toHaveBeenCalledWith(
			"✓ Akiflow calendar event created successfully",
		);

		consoleLogSpy.mockRestore();
	});

	it("uses an explicit calendar title without fabricating JSON output", async () => {
		// given
		const consoleLogSpy = spyOn(console, "log");
		readResourceSpy.mockResolvedValue([
			{
				id: "cal-primary",
				akiflow_account_id: "akiflow-account-1",
				akiflow_primary: true,
				primary: true,
				connector_id: "google",
				origin_id: "primary@example.com",
				origin_account_id: "google-account-1",
				title: "Primary",
				color: "#111111",
				read_only: false,
				hidden_at: null,
				deleted_at: null,
			},
			{
				id: "cal-explicit",
				akiflow_account_id: "akiflow-account-2",
				akiflow_primary: false,
				primary: false,
				connector_id: "google",
				origin_id: "explicit@example.com",
				origin_account_id: "google-account-2",
				title: "Explicit",
				color: "#222222",
				read_only: false,
				hidden_at: null,
				deleted_at: null,
			},
		] as any);
		fetchSpy.mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					success: true,
					message: null,
					data: [{ id: "event-json", title: "Demo" }],
				}),
				{ status: 200 },
			),
		);

		// when
		await expectReceiptOnlyCommandFailure(() =>
			createEventCommand.run!({
				args: {
					title: "Demo",
					date: "2026-06-20",
					at: "10:00",
					duration: "30m",
					calendar: "Explicit",
					json: true,
					_: [],
				},
				rawArgs: [],
			} as any),
		);

		// then
		const operations = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string);
		expect(operations[0].calendar_id).toBe("cal-explicit");
		expect(operations[0].account_id).toBe("akiflow-account-2");
		expect(consoleLogSpy).toHaveBeenCalledTimes(1);
		const envelope = JSON.parse(String(consoleLogSpy.mock.calls[0]?.[0]));
		expect(envelope.status).toBe("unknown");
		expect(envelope.result).toBeNull();

		consoleLogSpy.mockRestore();
	});

	it("reads event description from --description-file without shell expansion", async () => {
		// given
		const tempDir = mkdtempSync(join(tmpdir(), "af-create-event-"));
		const descriptionPath = join(tempDir, "description.txt");
		writeFileSync(descriptionPath, "Credit hold: $300\nBring ID.", "utf-8");
		readResourceSpy.mockResolvedValue([
			{
				id: "cal-123",
				akiflow_account_id: "akiflow-account-1",
				akiflow_primary: true,
				primary: true,
				connector_id: "google",
				origin_id: "person@example.com",
				origin_account_id: "google-account-1",
				title: "Personal",
				color: "#7986cb",
				read_only: false,
				hidden_at: null,
				deleted_at: null,
			},
		] as any);
		fetchSpy.mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					success: true,
					message: null,
					data: [{ id: "event-123", title: "Rental pickup" }],
				}),
				{ status: 200 },
			),
		);

		// when
		await expectReceiptOnlyCommandFailure(() =>
			createEventCommand.run!({
				args: {
					title: "Rental pickup",
					date: "2026-06-20",
					at: "09:00",
					duration: "30m",
					"description-file": descriptionPath,
					json: false,
					_: [],
				},
				rawArgs: [],
			} as any),
		);

		// then
		const operations = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string);
		expect(operations[0].payload.event.description).toBe(
			"Credit hold: $300\nBring ID.",
		);
	});

	describe("createTaskCommand status", () => {
		const echoTasks = async (
			_url: string | URL | Request,
			options?: RequestInit,
		) =>
			new Response(
				JSON.stringify({
					success: true,
					message: null,
					data: JSON.parse(options?.body as string),
				}),
				{ status: 200 },
			);

		const sentTask = () => {
			const call = fetchSpy.mock.calls.find((c: any) =>
				String(c[0]).endsWith("/v5/tasks"),
			);
			expect(call).toBeDefined();
			return JSON.parse(call![1]?.body as string)[0];
		};

		it("sends status 2 for a date-only create so it lands planned, not in the inbox", async () => {
			fetchSpy.mockImplementation(echoTasks);
			const output = spyOn(console, "log").mockImplementation(() => {});
			try {
				await createTaskCommand.run!({
					args: { title: "Date-only task", date: "2026-12-30", _: [] },
					rawArgs: [],
				} as any);
				const task = sentTask();
				expect(task.date).toBe("2026-12-30");
				expect(task.datetime).toBeUndefined();
				expect(task.calendar_id).toBeUndefined();
				expect(task.status).toBe(2);
			} finally {
				output.mockRestore();
			}
		});

		it("sends status 1 for an undated create so it lands in the inbox explicitly", async () => {
			fetchSpy.mockImplementation(echoTasks);
			const output = spyOn(console, "log").mockImplementation(() => {});
			try {
				await createTaskCommand.run!({
					args: { title: "Someday task", _: [] },
					rawArgs: [],
				} as any);
				const task = sentTask();
				expect(task.date).toBeUndefined();
				expect(task.datetime).toBeUndefined();
				expect(task.status).toBe(1);
			} finally {
				output.mockRestore();
			}
		});

		it("sends status 2 and the default calendar for a timed create", async () => {
			readResourceSpy.mockResolvedValue([
				{
					id: "cal-123",
					akiflow_account_id: "akiflow-account-1",
					akiflow_primary: true,
					primary: true,
					connector_id: "google",
					origin_id: "person@example.com",
					origin_account_id: "google-account-1",
					title: "Personal",
					color: "#7986cb",
					read_only: false,
					hidden_at: null,
					deleted_at: null,
				},
			] as any);
			fetchSpy.mockImplementation(echoTasks);
			const output = spyOn(console, "log").mockImplementation(() => {});
			try {
				await createTaskCommand.run!({
					args: {
						title: "Timed task",
						date: "2026-12-30",
						at: "09:00",
						timezone: "UTC",
						_: [],
					},
					rawArgs: [],
				} as any);
				const task = sentTask();
				expect(task.datetime).toBe("2026-12-30T09:00:00.000Z");
				expect(task.calendar_id).toBe("cal-123");
				expect(task.status).toBe(2);
			} finally {
				output.mockRestore();
			}
		});
	});
});
