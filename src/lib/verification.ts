import type { AkiflowClient } from "./api/client";
import type { Event, Task, TimeSlot } from "./api/types";

export interface VerificationOptions {
	timeoutMs?: number;
	pollIntervalMs?: number;
	/** Return after one scan, allowing callers to manage pending polling. */
	singlePoll?: boolean;
	maxPages?: number;
	/**
	 * Sync token captured BEFORE the mutation being verified. When set, each
	 * poll is a delta scan: the first poll pages the changes since this token
	 * and later polls continue from the previous poll's final token, so a
	 * change that lands mid-verification appears in the next delta. This
	 * avoids re-paginating the whole resource on every poll. Callers must
	 * capture the token before submitting the mutation — a token captured
	 * after the change is already visible cannot prove it, because the
	 * change would not appear in the delta. If a delta request fails (for
	 * example an expired token), the remaining polls fall back to tokenless
	 * full scans, preserving the previous behaviour.
	 */
	baselineSyncToken?: string;
}

export interface VerificationResult<T> {
	status: "verified" | "pending" | "mismatch" | "timeout";
	observed: T | null;
	differingFields: string[];
	error?: string;
}

export type ExpectedEventFields = Partial<
	Pick<
		Event,
		| "title"
		| "description"
		| "start_time"
		| "end_time"
		| "start_date"
		| "end_date"
		| "start_datetime_tz"
		| "end_datetime_tz"
		| "recurrence"
	>
> & { location?: string | null };

export type ExpectedTaskFields = Partial<
	Pick<
		Task,
		| "title"
		| "description"
		| "date"
		| "datetime"
		| "datetime_tz"
		| "duration"
		| "done"
		| "status"
		| "calendar_id"
		| "time_slot_id"
	>
>;

type VerificationClient = Pick<AkiflowClient, "get">;

function equalField(
	field: string,
	actual: unknown,
	expected: unknown,
): boolean {
	// Akiflow canonicalizes cleared descriptions to null on provider sync.
	// Missing fields remain mismatches; only the two observed empty forms agree.
	if (
		field === "description" &&
		(actual === null || actual === "") &&
		(expected === null || expected === "")
	)
		return true;

	if (
		["start_time", "end_time", "datetime", "original_start_time"].includes(
			field,
		) &&
		typeof actual === "string" &&
		typeof expected === "string"
	) {
		// Require explicit offsets: parsing local wall times depends on the host zone.
		const offset = /(?:Z|[+-]\d{2}:\d{2})$/i;
		return (
			offset.test(actual) &&
			offset.test(expected) &&
			Number.isFinite(Date.parse(actual)) &&
			Date.parse(actual) === Date.parse(expected)
		);
	}
	if (
		actual !== null &&
		expected !== null &&
		typeof actual === "object" &&
		typeof expected === "object"
	) {
		if (Array.isArray(actual) !== Array.isArray(expected)) return false;
		const left = Object.entries(actual);
		const right = Object.entries(expected);
		return (
			left.length === right.length &&
			left.every(
				([key, value]) =>
					Object.hasOwn(expected, key) &&
					equalField(key, value, (expected as Record<string, unknown>)[key]),
			)
		);
	}
	return actual === expected;
}

async function verifyFields<T extends { id: string }>(
	client: VerificationClient,
	path: string,
	id: string,
	expected: Record<string, unknown>,
	opts: VerificationOptions,
	deletion = false,
	allowCancellation = false,
): Promise<VerificationResult<T>> {
	const timeoutMs = opts.timeoutMs ?? 15000;
	const pollIntervalMs = opts.pollIntervalMs ?? 1500;
	const maxPages = opts.maxPages ?? 100;
	if (
		!Number.isFinite(timeoutMs) ||
		timeoutMs < 0 ||
		!Number.isFinite(pollIntervalMs) ||
		pollIntervalMs <= 0 ||
		!Number.isInteger(maxPages) ||
		maxPages <= 0
	) {
		throw new RangeError("Invalid verification bounds");
	}
	const deadline = performance.now() + timeoutMs;
	let observed: T | null = null;
	let differingFields: string[] = [];
	let error: string | undefined;
	const result = (
		status: VerificationResult<T>["status"],
	): VerificationResult<T> => ({
		status,
		observed,
		differingFields,
		...(error ? { error } : {}),
	});
	// Delta mode (opt-in via baselineSyncToken): each poll pages only the
	// changes since the previous poll's final token instead of rescanning
	// the whole resource. A failed delta poll disables delta mode so the
	// next poll is a tokenless full scan, as before.
	let deltaCursor: string | undefined = opts.baselineSyncToken;
	while (performance.now() < deadline) {
		let cursor: string | undefined = deltaCursor;
		const seen = new Set<string>();
		const records = new Map<string, T>();
		let complete = false;
		let finalToken: string | undefined;
		for (
			let page = 0;
			page < maxPages && performance.now() < deadline;
			page++
		) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				// Client GET goes directly to HTTP; never use the local cache.
				// Without a caller-supplied baselineSyncToken each scan restarts
				// tokenless; with one, scans page deltas from the previous scan's
				// final token. Bound even a hung transport by the deadline.
				const response = await Promise.race([
					client.get<T[]>(path, { limit: 2500, sync_token: cursor }),
					new Promise<never>((_, reject) => {
						timer = setTimeout(
							() => reject(new Error("Verification deadline exceeded")),
							Math.max(0, deadline - performance.now()),
						);
					}),
				]);
				if (performance.now() >= deadline) return result("timeout");
				if (response.success !== true || !Array.isArray(response.data))
					throw new Error(response.message ?? "Invalid verification response");
				for (const record of response.data) records.set(record.id, record);
				if (typeof response.sync_token === "string" && response.sync_token)
					finalToken = response.sync_token;
				if (response.has_next_page !== true) {
					complete = true;
					break;
				}
				if (!response.sync_token || seen.has(response.sync_token))
					throw new Error("Verification pagination did not advance");
				seen.add(response.sync_token);
				cursor = response.sync_token;
			} catch (cause) {
				error = cause instanceof Error ? cause.message : String(cause);
				break;
			} finally {
				if (timer !== undefined) clearTimeout(timer);
			}
		}
		if (deltaCursor !== undefined) {
			// Advance the delta baseline only on a complete scan; any failure
			// (expired token, page limit, transport error) drops back to
			// tokenless full scans for the remaining polls.
			if (complete && finalToken) deltaCursor = finalToken;
			else if (!complete) deltaCursor = undefined;
		}
		if (complete) {
			error = undefined;
			observed = records.get(id) ?? null;
			differingFields = [];
			if (observed) {
				const record = observed as T & Record<string, unknown>;
				if (deletion) {
					if (
						record.deleted_at != null ||
						(path === "/v5/tasks" && record.status === 9) ||
						(allowCancellation && record.status === "cancelled")
					) {
						differingFields = Object.entries(expected)
							.filter(
								([field, value]) => !equalField(field, record[field], value),
							)
							.map(([field]) => field);
						if (differingFields.length === 0) return result("verified");
					} else
						differingFields = [
							allowCancellation ? "cancelled_or_deleted" : "deleted_at",
						];
				} else
					for (const [field, value] of Object.entries(expected)) {
						const actual =
							field === "location"
								? ((record.content as Record<string, unknown> | null)
										?.location ?? null)
								: record[field];
						if (!equalField(field, actual, value)) differingFields.push(field);
					}
				if (!deletion && record.deleted_at != null)
					differingFields.push("deleted_at");
				if (
					!deletion &&
					(record.status === "cancelled" ||
						(path === "/v5/tasks" && record.status === 9))
				)
					differingFields.push("status");
				if (differingFields.length === 0) return result("verified");
				// Only an explicit async marker makes an observed difference pending.
				// Mismatch describes this uncached observation, not provider causality.
				if (!deletion && record.status !== "pending") return result("mismatch");
			}
		} else if (!error) error = "Verification page limit exceeded";
		if (performance.now() >= deadline) return result("timeout");
		if (opts.singlePoll) return result("pending");
		await new Promise((resolve) =>
			setTimeout(
				resolve,
				Math.min(pollIntervalMs, Math.max(0, deadline - performance.now())),
			),
		);
	}
	return result("timeout");
}

/** Fresh paginated Akiflow observation; does not prove Google/provider state. */
export function verifyEventFields(
	client: VerificationClient,
	eventId: string,
	expected: ExpectedEventFields,
	opts: VerificationOptions = {},
): Promise<VerificationResult<Event>> {
	return verifyFields<Event>(client, "/v5/events", eventId, expected, opts);
}

export function verifyTaskFields(
	client: VerificationClient,
	taskId: string,
	expected: ExpectedTaskFields,
	opts: VerificationOptions = {},
): Promise<VerificationResult<Task>> {
	return verifyFields<Task>(client, "/v5/tasks", taskId, expected, opts);
}

/** A fresh tombstone proves deletion; mere absence does not. */
export function verifyEventDeleted(
	client: VerificationClient,
	eventId: string,
	opts: VerificationOptions = {},
): Promise<VerificationResult<Event>> {
	return verifyFields<Event>(client, "/v5/events", eventId, {}, opts, true);
}

export function verifyTaskDeleted(
	client: VerificationClient,
	taskId: string,
	opts: VerificationOptions = {},
): Promise<VerificationResult<Task>> {
	return verifyFields<Task>(client, "/v5/tasks", taskId, {}, opts, true);
}

export function verifyTimeSlotFields(
	client: VerificationClient,
	slotId: string,
	expected: Partial<TimeSlot>,
	opts: VerificationOptions = {},
): Promise<VerificationResult<TimeSlot>> {
	return verifyFields<TimeSlot>(
		client,
		"/v5/time_slots",
		slotId,
		expected,
		opts,
	);
}

/** A fresh tombstone proves slot deletion; absence alone remains uncertain. */
export function verifyTimeSlotDeleted(
	client: VerificationClient,
	slotId: string,
	opts: VerificationOptions = {},
): Promise<VerificationResult<TimeSlot>> {
	return verifyFields<TimeSlot>(
		client,
		"/v5/time_slots",
		slotId,
		{},
		opts,
		true,
	);
}

/** Native occurrence cancellations keep deleted_at:null. Require full anchored identity. */
export function verifyEventInstanceDeleted(
	client: VerificationClient,
	instance: { event: Event; parent: Event; anchor: string; allDay: boolean },
	opts: VerificationOptions = {},
): Promise<VerificationResult<Event>> {
	return verifyFields<Event>(
		client,
		"/v5/events",
		instance.event.id,
		{
			recurring_id: instance.parent.id,
			calendar_id: instance.parent.calendar_id,
			akiflow_account_id: instance.parent.akiflow_account_id,
			connector_id: instance.parent.connector_id,
			[instance.allDay ? "original_start_date" : "original_start_time"]:
				instance.anchor,
		},
		opts,
		true,
		true,
	);
}
