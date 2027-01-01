import { readFile } from "node:fs/promises";
import { defineCommand } from "citty";
import { addCivilDays, moveAllDaySpan } from "../lib/all-day";
import { createClient } from "../lib/api/client";
import {
	buildDeleteEventOperation,
	buildPatchEventOperation,
	type EventSendUpdates,
	eventOperationRoute,
	eventTargetRejectionReason,
	InvalidEventTargetError,
	parseSendUpdates,
	providerEventPayload,
} from "../lib/api/event-intents";
import type { CreateEventPayload, Event } from "../lib/api/types";
import { isReadOnlyCanonical } from "../lib/api/types";
import { verifyEventAttendees } from "../lib/attendee-verification";
import { refreshResource, upsertResourceRecords } from "../lib/cache";
import {
	createDateTimeUTC,
	getLocalTimezone,
	parseDate,
	parseTime,
} from "../lib/date-parser";
import {
	dryRunArgs,
	mutationReader,
	previewItem,
	printDryRun,
} from "../lib/dry-run";
import { parseDurationToSeconds } from "../lib/duration-parser";
import {
	clearCreatedEvent,
	deleteNeedsConfirmation,
	loadCreatedEventIds,
} from "../lib/event-creation-journal";
import { outputMutation } from "../lib/mutation-output";
import { truncateSeriesUntil } from "../lib/recurrence";
import { isRecurringEventMaster } from "../lib/recurrence-expansion";
import {
	buildInstanceDelete,
	buildInstancePatch,
	type RecurrenceInstance,
	resolveRecurrenceInstance,
} from "../lib/recurrence-instance";
import {
	formatInTimezone,
	parseCalendarDate,
	validateTimezone,
	zonedTimeToUtc,
} from "../lib/timezone";
import { resolveEffectiveTimezone } from "../lib/timezone-profile";
import {
	type VerificationResult,
	verifyEventDeleted,
	verifyEventFields,
	verifyEventInstanceDeleted,
} from "../lib/verification";
import {
	verificationOptions,
	verificationOptionsWithBaseline,
	verifyFlag,
} from "../lib/verify-flag";
import { createEventCommand } from "./create";

type MutableEvent = Record<string, unknown>;

const ATTENDEE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function fail(message: string, exitCode = 1): never {
	console.error(`Error: ${message}`);
	process.exit(exitCode);
}

/**
 * Parse a `--send-updates` flag value. Guest notifications default to `none`
 * (silent) per David's standing rule.
 */
export function resolveSendUpdatesFlag(
	value: unknown,
	flagName = "--send-updates",
): EventSendUpdates {
	const parsed = parseSendUpdates(value);
	if (!parsed) {
		fail(`Invalid ${flagName} "${value}". Expected "none" or "all".`);
	}
	return parsed;
}

function resolveDateInput(dateInput: string | undefined): string {
	if (!dateInput) fail("Event update requires --date");

	// Validate as a real calendar date first (rejects 2026-02-30).
	const isoMatch = dateInput.match(/^(\d{4})-(\d{2})-(\d{2})$/);
	if (isoMatch) {
		try {
			parseCalendarDate(isoMatch[0]);
			return isoMatch[0];
		} catch (error) {
			fail(error instanceof Error ? error.message : String(error));
		}
	}

	const parsed = parseDate(dateInput);
	if (!parsed) fail(`Could not parse date "${dateInput}"`);

	return parsed;
}

function resolveTimeInput(
	date: string,
	timeInput: string | undefined,
	timezone: string,
	fold?: "first" | "second",
): string {
	if (!timeInput) fail("Event update requires --at");

	const parsedTime = parseTime(timeInput);
	if (!parsedTime) {
		fail(
			`Invalid time format "${timeInput}". Expected format: HH:MM (e.g., 21:00, 14:30)`,
		);
	}

	try {
		return zonedTimeToUtc(
			date,
			parsedTime.hours,
			parsedTime.minutes,
			timezone,
			fold,
		);
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error));
	}
}

async function resolveDescription(
	description: string | undefined,
	descriptionFile: string | undefined,
	fallback: string | null,
): Promise<string> {
	if (description && descriptionFile) {
		fail("Use either --description or --description-file, not both");
	}

	if (descriptionFile) {
		try {
			return await readFile(descriptionFile, "utf-8");
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			fail(`Could not read description file "${descriptionFile}": ${message}`);
		}
	}

	return description ?? fallback ?? "";
}

function rejectVirtualEventId(identifier: string): void {
	if (identifier.startsWith("virtual:")) {
		fail(
			"Virtual recurring event occurrences are read-only. Use the real series ID and an explicit recurrence scope.",
		);
	}
}

export function resolveCachedEvent(events: Event[], identifier: string): Event {
	rejectVirtualEventId(identifier);
	const exact = events.find((event) => event.id === identifier);
	if (exact) return exact;

	const matches = events.filter((event) => event.id.startsWith(identifier));
	const [match] = matches;
	if (matches.length === 1 && match) return match;
	if (matches.length > 1) {
		fail(
			`Event id prefix "${identifier}" is ambiguous (${matches
				.map((event) => event.id)
				.join(", ")}). Use a longer id.`,
		);
	}

	fail(
		`Event "${identifier}" was not found in the Akiflow event cache. Run af refresh and try again.`,
	);
}

export function validateMutableTimedGoogleEvent(
	event: Event,
	allowRecurring = false,
	allowAllDay = false,
): void {
	// Central target rejection (cancelled/deleted/read-only/hidden) with
	// precise reasons; the v1 capability limits below are CLI-specific.
	const targetReason = eventTargetRejectionReason(event);
	if (targetReason) fail(`Event "${event.id}": ${targetReason}`);
	if (event.connector_id !== "google") {
		fail(
			`af event supports Google calendar events only in v1. Event "${event.id}" uses connector "${event.connector_id}".`,
		);
	}
	if (
		!allowAllDay &&
		(event.start_date || event.end_date || !event.start_time || !event.end_time)
	) {
		fail(`Event "${event.id}" is all-day or missing timed start/end fields`);
	}
	if (
		!allowRecurring &&
		(event.recurring_id ||
			event.origin_recurring_id ||
			(Array.isArray(event.recurrence)
				? event.recurrence.length > 0
				: event.recurrence) ||
			event.recurrence_exception)
	) {
		fail(
			`Event "${event.id}" is recurring; recurring event updates are not implemented in v1`,
		);
	}
}

function cloneEventForUpdate(event: Event): MutableEvent {
	const payload: MutableEvent = { ...event };
	delete payload.data;
	delete payload.fingerprints;
	delete payload.user_id;
	return payload;
}

function eventOperationBase(event: Event): Record<string, unknown> {
	const base: Record<string, unknown> = {
		title: event.title ?? "",
		description: event.description ?? "",
		start_time: event.start_time,
		end_time: event.end_time,
		start_datetime_tz: event.start_datetime_tz,
	};
	if (event.end_datetime_tz) base.end_datetime_tz = event.end_datetime_tz;

	const location = event.content?.location;
	if (typeof location === "string" && location.trim()) {
		base.location = location.trim();
	}
	if ((event.attendees ?? []).length > 0) base.attendees = event.attendees;
	if (
		Array.isArray(event.recurrence)
			? event.recurrence.length > 0
			: event.recurrence
	) {
		base.recurrence = event.recurrence;
	}

	return base;
}

function scopedEventOperationRoute(event: Event, scope: string | null) {
	return eventOperationRoute(
		scope === "series" && isRecurringEventMaster(event)
			? { ...event, hidden: false }
			: event,
	);
}

export interface BuildEventUpdatePayloadInput {
	event: Event;
	title?: string;
	description: string;
	location?: string;
	startTime: string;
	endTime: string;
	timezone?: string;
	sendUpdates?: EventSendUpdates;
	now?: string;
}

export function buildEventUpdatePayload({
	event,
	title,
	description,
	location,
	startTime,
	endTime,
	timezone = getLocalTimezone(),
	sendUpdates = "none",
	now = new Date().toISOString(),
}: BuildEventUpdatePayloadInput): CreateEventPayload {
	const payload = cloneEventForUpdate(event);
	const content =
		event.content && typeof event.content === "object"
			? { ...event.content }
			: {};

	content.sendUpdates = sendUpdates;
	if (location !== undefined) {
		if (location.trim()) content.location = location.trim();
		else content.location = null;
	}

	payload.title = title ?? event.title ?? "";
	payload.description = description;
	payload.start_time = startTime;
	payload.end_time = endTime;
	payload.start_datetime_tz = timezone;
	payload.end_datetime_tz = timezone;
	payload.start_date = null;
	payload.end_date = null;
	payload.content = content;
	payload.global_updated_at = now;

	return payload as unknown as CreateEventPayload;
}

export function buildEventDeletePayload({
	event,
	sendUpdates = "none",
	now = new Date().toISOString(),
}: {
	event: Event;
	sendUpdates?: EventSendUpdates;
	now?: string;
}): CreateEventPayload {
	const payload = cloneEventForUpdate(event);
	const content =
		event.content && typeof event.content === "object"
			? { ...event.content }
			: {};

	content.sendUpdates = sendUpdates;
	payload.status = "cancelled";
	payload.content = content;
	payload.deleted_at = now;
	payload.global_updated_at = now;

	return payload as unknown as CreateEventPayload;
}

function normalizeEmail(value: string): string {
	return value.trim().toLowerCase();
}

function attendeeEmail(value: unknown): string | null {
	if (!value || typeof value !== "object") return null;
	const email = (value as { email?: unknown }).email;
	if (typeof email !== "string") return null;
	const normalized = normalizeEmail(email);
	return normalized || null;
}

export function existingAttendeeEmails(event: Event): Set<string> {
	return new Set(
		(event.attendees ?? [])
			.map(attendeeEmail)
			.filter((email): email is string => email != null),
	);
}

export function collectAttendeeEmails(args: Record<string, unknown>): string[] {
	const positional = Array.isArray(args._) ? [...args._] : [];
	if (
		positional.length > 0 &&
		normalizeEmail(String(positional[0])) ===
			normalizeEmail(String(args.id ?? ""))
	) {
		positional.shift();
	}
	if (
		positional.length > 0 &&
		normalizeEmail(String(positional[0])) ===
			normalizeEmail(String(args.email ?? ""))
	) {
		positional.shift();
	}

	const rawValues = [args.email, ...positional].flatMap((value) => {
		if (value == null) return [];
		return Array.isArray(value) ? value : [value];
	});
	const emails = rawValues
		.map((value) => normalizeEmail(String(value)))
		.filter(Boolean);
	const uniqueEmails = [...new Set(emails)];
	const invalid = uniqueEmails.filter(
		(email) => !ATTENDEE_EMAIL_RE.test(email),
	);

	if (invalid.length > 0) {
		fail(
			`Invalid attendee email${invalid.length === 1 ? "" : "s"}: ${invalid.join(", ")}`,
		);
	}

	if (uniqueEmails.length === 0)
		fail("At least one attendee email is required");

	return uniqueEmails;
}

export interface AttendeePatchIntent {
	/** Pre-edit provider fields (the operation base). */
	base: Record<string, unknown>;
	/** Desired provider fields: the full merged attendee list. */
	changes: Record<string, unknown>;
	sendUpdates: EventSendUpdates;
}

/**
 * Build an attendee-list patch as a v5 patch intent. Attendee edits ride the
 * supported v5 event_operations path (`operation: "patch"` with the full
 * merged attendee list in `changes`); the legacy `POST /v3/events/modifiers`
 * endpoint returns HTTP 410 and is no longer used.
 */
export function buildAttendeePatchIntent({
	event,
	add,
	remove,
	sendUpdates = "none",
}: {
	event: Event;
	add: string[];
	remove: string[];
	sendUpdates?: EventSendUpdates;
}): AttendeePatchIntent {
	const removeSet = new Set(remove.map(normalizeEmail));
	const kept = (event.attendees ?? []).filter((attendee) => {
		const email = attendeeEmail(attendee);
		return !email || !removeSet.has(email);
	});
	const added = add.map((email) => ({
		email: normalizeEmail(email),
		responseStatus: "needsAction",
	}));
	return {
		base: eventOperationBase(event),
		changes: { attendees: [...kept, ...added] },
		sendUpdates,
	};
}

export const eventUpdateCommand = defineCommand({
	meta: {
		name: "update",
		description: "Update timing and basic fields for a Google event",
	},
	args: {
		...dryRunArgs,
		id: {
			type: "positional",
			description: "Event id or unique id prefix",
			required: true,
		},
		date: {
			type: "string",
			description: "Event date (YYYY-MM-DD or natural language)",
			alias: "d",
		},
		"all-day": {
			type: "boolean",
			description:
				"Explicitly retain date-only event timing; never converts a timed event",
		},
		"end-date": {
			type: "string",
			description: "Exclusive end date for an existing all-day event",
		},
		at: {
			type: "string",
			description: "Local start time (e.g., '09:30')",
		},
		timezone: {
			type: "string",
			description:
				"Timed events only: IANA timezone for --date/--at; defaults to existing event zone, then profile, then local. All-day dates use their calendar.",
		},
		fold: {
			type: "string",
			description:
				'Disambiguate DST fold: "first" (before transition) or "second" (after). Required if the time is ambiguous.',
		},
		duration: {
			type: "string",
			description: "Event duration (e.g., '30m', '1h')",
		},
		title: {
			type: "string",
			description: "New event title",
		},
		description: {
			type: "string",
			description: "New event description",
		},
		"description-file": {
			type: "string",
			description: "Read event description from a UTF-8 text file",
		},
		location: {
			type: "string",
			description: "New event location; pass an empty value to clear",
		},
		"send-updates": {
			type: "string",
			description: "Guest notification mode: none (default, silent) or all",
		},
		scope: {
			type: "string",
			description:
				"Recurrence scope: 'series' edits the series master, 'instance' edits a single occurrence (requires --instance-anchor or a resolved instance; uses native Akiflow exception operations)",
		},
		"instance-anchor": {
			type: "string",
			description:
				"Original anchor of the instance (ISO instant or all-day YYYY-MM-DD). Defaults to the resolved event's original_start_time. Never uses current start_time.",
		},
		verify: verifyFlag,
		json: {
			type: "boolean",
			description: "Output versioned mutation receipts as JSON",
		},
	},
	run: async (context) => {
		const args = context.args as Record<string, unknown>;
		rejectVirtualEventId(args.id as string);
		const client = createClient();
		const sendUpdates = resolveSendUpdatesFlag(args["send-updates"]);
		// Refresh events first so the update's operation base is built from the
		// latest server state. Without this, back-to-back updates build the
		// second operation from stale cache and the server silently drops it.
		if (!args["dry-run"]) await refreshResource(client, "events");
		const events = await mutationReader(args["dry-run"] === true)(
			client,
			"events",
		);

		// Scoped recurrence edits (Workstream J): validate scope before
		// resolving the event so invalid values fail fast with exit 2.
		const scope = (args.scope as string | undefined)?.trim() || null;
		if (scope && scope !== "series" && scope !== "instance") {
			console.error(
				`Error: Invalid --scope "${args.scope}". Expected "series" or "instance".`,
			);
			process.exit(2);
		}

		let event = resolveCachedEvent(events, args.id as string);
		let instance: RecurrenceInstance | undefined;
		// The official client marks every recurring parent hidden on sync.
		// Explicit recurring scope resolves through that structural master;
		// the actual occurrence retains its independent hidden/lifecycle guard.
		validateMutableTimedGoogleEvent(
			scope !== null && isRecurringEventMaster(event)
				? { ...event, hidden: false }
				: event,
			scope !== null,
			true,
		);

		if (
			scope === "series" &&
			((event.recurring_id && event.recurring_id !== event.id) ||
				(event.origin_recurring_id &&
					event.origin_recurring_id !== event.origin_id) ||
				event.recurrence_exception ||
				(event.original_start_time &&
					!(Array.isArray(event.recurrence) && event.recurrence.length > 0)))
		) {
			fail(
				`Event "${event.id}" is a recurrence instance; --scope series requires the series master UUID`,
			);
		}
		const isRecurring =
			(Array.isArray(event.recurrence)
				? event.recurrence.length > 0
				: !!event.recurrence) ||
			!!event.recurring_id ||
			!!event.original_start_time;
		if (scope === "instance") {
			try {
				instance = resolveRecurrenceInstance(
					event,
					events,
					(args["instance-anchor"] as string | undefined)?.trim(),
				);
				event = instance.event;
				validateMutableTimedGoogleEvent(event, true, true);
			} catch (error) {
				fail(error instanceof Error ? error.message : String(error), 2);
			}
		}
		if (isRecurring && !scope) {
			// Safe default: require explicit scope for recurring events to avoid
			// accidentally editing the whole series (or an instance).
			console.error(
				"Error: Event is recurring. Specify --scope series to edit the series master, or --scope instance for a single occurrence.",
			);
			process.exit(2);
		}

		if (event.start_date != null || event.end_date != null) {
			if (
				!event.start_date ||
				!event.end_date ||
				event.start_time ||
				event.end_time
			)
				fail("All-day event has inconsistent observed date/time fields", 2);
			if (
				args.at !== undefined ||
				args.duration !== undefined ||
				args.fold !== undefined
			)
				fail(
					"All-day updates do not accept --at, --duration or --fold; implicit conversion is refused",
					2,
				);
			if (args.timezone !== undefined)
				fail(
					"All-day events use civil dates in their calendar; --timezone is only supported for timed event updates",
					2,
				);
			const changes: Record<string, unknown> = {};
			if (args.title !== undefined) changes.title = args.title;
			if (
				args.description !== undefined ||
				args["description-file"] !== undefined
			)
				changes.description = await resolveDescription(
					args.description as string | undefined,
					args["description-file"] as string | undefined,
					event.description,
				);
			if (args.location !== undefined)
				changes.location = String(args.location).trim() || null;
			try {
				if (args.date !== undefined || args["end-date"] !== undefined) {
					const span = moveAllDaySpan(
						event.start_date,
						addCivilDays(event.end_date, 1),
						args.date ? resolveDateInput(String(args.date)) : undefined,
						args["end-date"] as string | undefined,
					);
					Object.assign(changes, {
						start_date: span.start_date,
						end_date: addCivilDays(span.end_date, -1),
					});
				}
			} catch (error) {
				fail(error instanceof Error ? error.message : String(error), 2);
			}
			if (!Object.keys(changes).length)
				fail("No changes provided for event update", 2);
			if (args["dry-run"]) {
				printDryRun(
					[previewItem(event, { ...event, ...changes }, sendUpdates)],
					args.json === true,
				);
				return;
			}
			const observedBase = {
				...eventOperationBase(event),
				start_date: event.start_date,
				end_date: event.end_date,
			};
			const base = Object.fromEntries(
				Object.entries(observedBase).filter(([key]) =>
					Object.hasOwn(changes, key),
				),
			);
			const verifyOpts =
				args.verify === true
					? await verificationOptionsWithBaseline("events")
					: verificationOptions();
			const response = await client.submitEventOperations([
				instance
					? buildInstancePatch(instance, base, changes, sendUpdates)
					: buildPatchEventOperation(
							scopedEventOperationRoute(event, scope),
							base,
							changes,
							sendUpdates,
						),
			]);
			const verifications = new Map<string, VerificationResult<Event>>();
			if (
				["accepted", "pending"].includes(response.receipts[0]?.status ?? "") &&
				args.verify === true
			) {
				const verification = await verifyEventFields(
					client,
					event.id,
					changes,
					verifyOpts,
				);
				verifications.set(event.id, verification);
				if (verification.status === "verified" && verification.observed)
					await upsertResourceRecords("events", [verification.observed]);
			}
			outputMutation({
				command: "event update",
				json: args.json === true,
				receipts: response.receipts,
				verifications,
				result: verifications.get(event.id)?.observed ?? null,
			});
			return;
		}
		if (args["all-day"] === true || args["end-date"] !== undefined)
			fail(
				"Date-only flags require an existing all-day event; implicit conversion is refused",
				2,
			);

		// Resolve the effective timezone for this update.
		// Precedence: explicit --timezone > event's existing zone > profile > local.
		// This preserves the event's zone unless the user explicitly overrides it.
		const foldArg = args.fold as string | undefined;
		if (foldArg !== undefined && foldArg !== "first" && foldArg !== "second") {
			console.error(
				`Error: Invalid --fold "${foldArg}". Expected "first" or "second".`,
			);
			process.exit(2);
		}
		const fold = foldArg as "first" | "second" | undefined;

		let updateTimezone: string;
		try {
			const explicitTz = args.timezone as string | undefined;
			if (explicitTz) {
				updateTimezone = validateTimezone(explicitTz);
			} else if (event.start_datetime_tz) {
				updateTimezone = event.start_datetime_tz;
			} else {
				updateTimezone = await resolveEffectiveTimezone();
			}
		} catch (error) {
			console.error(
				`Error: ${error instanceof Error ? error.message : String(error)}`,
			);
			process.exit(2);
		}

		// Extract the observed date/time in the event's timezone (not host local).
		const observedWall = formatInTimezone(
			event.start_time as string,
			updateTimezone,
		);
		const observedDate = `${observedWall.year}-${String(observedWall.month).padStart(2, "0")}-${String(observedWall.day).padStart(2, "0")}`;
		const date = args.date
			? resolveDateInput(args.date as string)
			: observedDate;
		const observedTime = `${String(observedWall.hours).padStart(2, "0")}:${String(observedWall.minutes).padStart(2, "0")}`;
		let startTime =
			args.date || args.at
				? resolveTimeInput(
						date,
						(args.at as string | undefined) ?? observedTime,
						updateTimezone,
						fold,
					)
				: (event.start_time as string);
		if (args.date && !args.at) {
			const instant = new Date(event.start_time!);
			startTime = new Date(
				Date.parse(startTime) +
					instant.getUTCSeconds() * 1000 +
					instant.getUTCMilliseconds(),
			).toISOString();
		}
		let durationSeconds =
			(Date.parse(event.end_time as string) -
				Date.parse(event.start_time as string)) /
			1000;
		if (args.duration) {
			try {
				durationSeconds = parseDurationToSeconds(args.duration as string);
			} catch (error) {
				fail(error instanceof Error ? error.message : String(error));
			}
		}
		if (!Number.isFinite(durationSeconds) || durationSeconds <= 0)
			fail("Event duration must be greater than zero", 2);
		const endTime = new Date(
			Date.parse(startTime) + durationSeconds * 1000,
		).toISOString();
		const description = await resolveDescription(
			args.description as string | undefined,
			args["description-file"] as string | undefined,
			event.description,
		);
		const payload = buildEventUpdatePayload({
			event,
			title: args.title as string | undefined,
			description,
			location: args.location as string | undefined,
			startTime,
			endTime,
			timezone: updateTimezone,
			sendUpdates,
		});

		if (args["dry-run"]) {
			printDryRun(
				[previewItem(event, payload, sendUpdates)],
				args.json === true,
			);
			return;
		}
		if (
			!args.date &&
			!args.at &&
			!args.timezone &&
			event.end_datetime_tz !== undefined
		) {
			payload.end_datetime_tz = event.end_datetime_tz;
		}

		// Patch only user-requested fields. Replaying a complete stale event
		// would overwrite an independent concurrent edit (title vs description).
		const changed = new Set<string>();
		if (args.title !== undefined) changed.add("title");
		if (
			args.description !== undefined ||
			args["description-file"] !== undefined
		)
			changed.add("description");
		if (args.location !== undefined) changed.add("location");
		if (args.date !== undefined || args.at !== undefined) {
			changed.add("start_time");
			changed.add("end_time");
			changed.add("start_datetime_tz");
			changed.add("end_datetime_tz");
		}
		if (args.duration !== undefined) changed.add("end_time");
		if (args.timezone !== undefined) {
			changed.add("start_datetime_tz");
			changed.add("end_datetime_tz");
		}
		if (changed.size === 0) fail("No changes provided for event update", 2);
		const desired = providerEventPayload(payload);
		const changes = Object.fromEntries(
			[...changed].map((field) => [
				field,
				field === "end_datetime_tz" ? payload.end_datetime_tz : desired[field],
			]),
		);
		const base = Object.fromEntries(
			Object.entries(eventOperationBase(event)).filter(([field]) =>
				changed.has(field),
			),
		);
		// Explicit patch intent: kind is fixed, never inferred from payload fields.
		const operation = instance
			? buildInstancePatch(instance, base, changes, sendUpdates)
			: buildPatchEventOperation(
					scopedEventOperationRoute(event, scope),
					base,
					changes,
					sendUpdates,
				);
		const verifyOpts =
			args.verify === true
				? await verificationOptionsWithBaseline("events")
				: verificationOptions();
		const response = await client.submitEventOperations([operation]);
		const receipt = response.receipts[0];
		const verifications = new Map<string, VerificationResult<Event>>();
		if (
			["accepted", "pending"].includes(receipt?.status ?? "") &&
			args.verify === true
		) {
			const verification = await verifyEventFields(
				client,
				event.id,
				changes,
				verifyOpts,
			);
			if (isReadOnlyCanonical(verification.observed)) {
				verification.status = "mismatch";
				verification.differingFields = [
					...verification.differingFields,
					"read_only",
				];
				verification.error = `Event "${event.id}" is read-only; further mutations are refused`;
			}
			verifications.set(event.id, verification);
			if (
				verification.observed &&
				(verification.status === "verified" ||
					isReadOnlyCanonical(verification.observed))
			) {
				await upsertResourceRecords("events", [verification.observed]);
			}
		} else if (
			receipt?.status === "accepted" &&
			receipt.result &&
			typeof receipt.result === "object"
		) {
			// Only accepted server-returned fields can be merged onto the observed
			// base. Submitted desired fields are never cached as confirmation.
			const returned = receipt.result as Partial<Event>;
			if (returned.id === event.id) {
				await upsertResourceRecords("events", [
					{
						...event,
						...returned,
						...(isReadOnlyCanonical(event) ? { read_only: true } : {}),
					},
				]);
			}
		}
		outputMutation({
			command: "event update",
			json: args.json === true,
			receipts: response.receipts,
			verifications,
			result:
				verifications.get(event.id)?.status === "verified"
					? verifications.get(event.id)?.observed
					: null,
		});
	},
});

export const eventDeleteCommand = defineCommand({
	meta: {
		name: "delete",
		description: "Delete a Google calendar event",
	},
	args: {
		...dryRunArgs,
		id: {
			type: "positional",
			description: "Event id or unique id prefix",
			required: true,
		},
		"send-updates": {
			type: "string",
			description: "Guest notification mode: none (default, silent) or all",
		},
		confirm: {
			type: "boolean",
			description:
				"Confirm deletion of an event this CLI did not create (required when the event is absent from the CLI's creation journal)",
		},
		scope: {
			type: "string",
			description:
				"Recurrence scope: 'series' truncates/deletes the series master (never loops instances), 'instance' deletes a single occurrence through a native Akiflow exception",
		},
		"instance-anchor": {
			type: "string",
			description:
				"Original occurrence anchor (explicit-offset ISO instant or all-day YYYY-MM-DD)",
		},
		"truncate-before": {
			type: "string",
			description:
				"With --scope series: truncate the series before this date (sets RRULE UNTIL) instead of deleting the master",
		},
		verify: verifyFlag,
		json: {
			type: "boolean",
			description: "Output versioned mutation receipts as JSON",
		},
	},
	run: async (context) => {
		const args = context.args as Record<string, unknown>;
		rejectVirtualEventId(args.id as string);
		const client = createClient();
		const sendUpdates = resolveSendUpdatesFlag(args["send-updates"]);
		if (!args["dry-run"]) await refreshResource(client, "events");

		const events = await mutationReader(args["dry-run"] === true)(
			client,
			"events",
		);

		// Scoped recurrence delete (Workstream J): validate scope before
		// resolving the event so invalid values fail fast with exit 2.
		// Series delete truncates or deletes the master — never loops instances.
		const scope = (args.scope as string | undefined)?.trim() || null;
		if (scope && scope !== "series" && scope !== "instance") {
			console.error(
				`Error: Invalid --scope "${args.scope}". Expected "series" or "instance".`,
			);
			process.exit(2);
		}

		let event = resolveCachedEvent(events, args.id as string);
		let instance: RecurrenceInstance | undefined;
		// The official client marks every recurring parent hidden on sync.
		// Explicit recurring scope resolves through that structural master;
		// the actual occurrence retains its independent hidden/lifecycle guard.
		validateMutableTimedGoogleEvent(
			scope !== null && isRecurringEventMaster(event)
				? { ...event, hidden: false }
				: event,
			scope !== null,
			true,
		);

		if (
			scope === "series" &&
			((event.recurring_id && event.recurring_id !== event.id) ||
				(event.origin_recurring_id &&
					event.origin_recurring_id !== event.origin_id) ||
				event.recurrence_exception ||
				(event.original_start_time &&
					!(Array.isArray(event.recurrence) && event.recurrence.length > 0)))
		) {
			fail(
				`Event "${event.id}" is a recurrence instance; --scope series requires the series master UUID`,
			);
		}
		const isRecurring =
			(Array.isArray(event.recurrence)
				? event.recurrence.length > 0
				: !!event.recurrence) || !!event.recurring_id;
		if (scope === "instance") {
			try {
				instance = resolveRecurrenceInstance(
					event,
					events,
					(args["instance-anchor"] as string | undefined)?.trim(),
				);
				event = instance.event;
				validateMutableTimedGoogleEvent(event, true, true);
			} catch (error) {
				fail(error instanceof Error ? error.message : String(error), 2);
			}
		}
		const truncateBefore = (
			args["truncate-before"] as string | undefined
		)?.trim();
		if (truncateBefore && scope !== "series")
			fail("--truncate-before requires --scope series", 2);
		if (scope === "series" && truncateBefore) {
			// The flag names an exclusive calendar-day boundary in the series zone.
			// RRULE UNTIL is inclusive, so stop one second before local midnight.
			let recurrence: string[];
			try {
				parseCalendarDate(truncateBefore);
				const seriesZone = event.start_date
					? "UTC"
					: event.start_datetime_tz || getLocalTimezone();
				const boundary = zonedTimeToUtc(truncateBefore, 0, 0, seriesZone);
				recurrence = truncateSeriesUntil(
					Array.isArray(event.recurrence) ? event.recurrence : null,
					new Date(Date.parse(boundary) - 1000),
					new Date(event.start_time ?? `${event.start_date}T00:00:00Z`),
					seriesZone,
				);
			} catch (error) {
				fail(error instanceof Error ? error.message : String(error), 2);
			}
			if (args["dry-run"]) {
				printDryRun(
					[previewItem(event, { ...event, recurrence }, sendUpdates)],
					args.json === true,
				);
				return;
			}
			if (
				args.confirm !== true &&
				deleteNeedsConfirmation(event.id, loadCreatedEventIds())
			)
				fail(
					`Event "${event.id}" was not created by this CLI. Re-run with --confirm to truncate its future occurrences.`,
				);
			const operation = buildPatchEventOperation(
				scopedEventOperationRoute(event, scope),
				{ recurrence: event.recurrence },
				{ recurrence },
				sendUpdates,
			);
			const verifyOpts =
				args.verify === true
					? await verificationOptionsWithBaseline("events")
					: verificationOptions();
			const response = await client.submitEventOperations([operation]);
			const verifications = new Map<string, VerificationResult<Event>>();
			if (
				args.verify === true &&
				["accepted", "pending"].includes(response.receipts[0]?.status ?? "")
			) {
				const verification = await verifyEventFields(
					client,
					event.id,
					{ recurrence },
					verifyOpts,
				);
				verifications.set(event.id, verification);
				if (verification.status === "verified" && verification.observed)
					await upsertResourceRecords("events", [verification.observed]);
			}
			outputMutation({
				command: "event delete",
				json: args.json === true,
				receipts: response.receipts,
				verifications,
				result: {
					event_id: event.id,
					scope: "series",
					action: "truncate",
					recurrence,
				},
			});
			return;
		}
		if (isRecurring && !scope) {
			console.error(
				"Error: Event is recurring. Specify --scope series to delete/truncate the series master.",
			);
			process.exit(2);
		}

		const payload = buildEventDeletePayload({ event, sendUpdates });
		if (args["dry-run"]) {
			printDryRun(
				[previewItem(event, payload, sendUpdates)],
				args.json === true,
			);
			return;
		}
		// Delete-propagation guard: the Akiflow server fans a submitted delete
		// out to Google Calendar, cancelling the event for everyone. Refuse to
		// cancel an event this CLI did not create unless the user explicitly
		// confirms — this is the 2026-09-26 "tilapia" shape, where a delete
		// could otherwise reach a Google-side event the CLI never made.
		const confirmed = args.confirm === true;
		if (
			!confirmed &&
			deleteNeedsConfirmation(event.id, loadCreatedEventIds())
		) {
			fail(
				`Event "${event.id}" ("${event.title ?? "untitled"}") was not created by this CLI. ` +
					`Deleting it cancels the event on Google Calendar. Re-run with --confirm to proceed.`,
			);
		}
		// Explicit delete intent: the operation kind is fixed here, never
		// inferred from the payload's status/deleted_at fields.
		const operation = instance
			? buildInstanceDelete(instance, sendUpdates)
			: buildDeleteEventOperation(
					scopedEventOperationRoute(event, scope),
					sendUpdates,
				);
		const verifyOpts =
			args.verify === true
				? await verificationOptionsWithBaseline("events")
				: verificationOptions();
		const response = await client.submitEventOperations([operation]);
		const receipt = response.receipts[0];
		if (receipt && receipt.status === "accepted") {
			await clearCreatedEvent(event.id);
		}
		const verifications = new Map<string, VerificationResult<Event>>();
		if (
			["accepted", "pending"].includes(receipt?.status ?? "") &&
			args.verify === true
		) {
			const verification = instance
				? await verifyEventInstanceDeleted(client, instance, verifyOpts)
				: await verifyEventDeleted(client, event.id, verifyOpts);
			if (isReadOnlyCanonical(verification.observed)) {
				verification.status = "mismatch";
				verification.differingFields = [
					...verification.differingFields,
					"read_only",
				];
				verification.error = `Event "${event.id}" is read-only; further mutations are refused`;
			}
			verifications.set(event.id, verification);
			if (
				verification.observed &&
				(verification.status === "verified" ||
					isReadOnlyCanonical(verification.observed))
			) {
				await upsertResourceRecords("events", [verification.observed]);
			}
		}
		outputMutation({
			command: "event delete",
			json: args.json === true,
			receipts: response.receipts,
			verifications,
			result:
				verifications.get(event.id)?.status === "verified"
					? verifications.get(event.id)?.observed
					: null,
		});
	},
});

async function runAttendeeCommand(
	args: Record<string, unknown>,
	mode: "add" | "remove",
): Promise<void> {
	const client = createClient();
	const sendUpdates = resolveSendUpdatesFlag(args["send-updates"]);
	// Refresh before the no-op decision: attendee membership must be observed
	// from the server, not from a possibly stale cache.
	if (!args["dry-run"]) await refreshResource(client, "events");
	const events = await mutationReader(args["dry-run"] === true)(
		client,
		"events",
	);
	const event = resolveCachedEvent(events, args.id as string);
	validateMutableTimedGoogleEvent(event);

	const requested = collectAttendeeEmails(args);
	const existing = existingAttendeeEmails(event);
	const toChange =
		mode === "add"
			? requested.filter((email) => !existing.has(email))
			: requested.filter((email) => existing.has(email));

	if (args["dry-run"]) {
		const after = {
			...event,
			attendees:
				mode === "add"
					? [...existing, ...toChange]
					: [...existing].filter((email) => !toChange.includes(email)),
		};
		printDryRun(
			[previewItem({ ...event, attendees: [...existing] }, after, sendUpdates)],
			args.json === true,
		);
		return;
	}
	if (toChange.length === 0) {
		const message =
			mode === "add"
				? "No attendees to add; all requested emails are already present."
				: "No attendees to remove; none of the requested emails are present.";
		if (args.json === true) {
			outputMutation({
				command: `event attendees ${mode}`,
				json: true,
				receipts: [],
				result: {
					event_id: event.id,
					action: mode,
					requested: requested.length,
					changed: 0,
					message,
				},
				warnings: [
					"No mutation submitted; attendee membership was observed during refresh.",
				],
			});
			return;
		}
		console.log(message);
		return;
	}

	const intent = buildAttendeePatchIntent({
		event,
		add: mode === "add" ? toChange : [],
		remove: mode === "remove" ? toChange : [],
		sendUpdates,
	});
	// Attendee edits ride the supported v5 event_operations path as an
	// explicit patch intent. The legacy POST /v3/events/modifiers endpoint
	// returns HTTP 410 and is never called.
	const operation = buildPatchEventOperation(
		eventOperationRoute(event),
		intent.base,
		intent.changes,
		intent.sendUpdates,
	);
	const verifyOpts =
		args.verify === true
			? await verificationOptionsWithBaseline("events")
			: verificationOptions();
	const response = await client.submitEventOperations([operation]);
	const receipts = response.receipts;
	const verifications = new Map<string, VerificationResult<Event>>();
	if (
		args.verify === true &&
		["accepted", "pending"].includes(receipts[0]?.status ?? "")
	) {
		const verification = await verifyEventAttendees(
			client,
			event.id,
			mode === "add" ? requested : [],
			mode === "remove" ? requested : [],
			verifyOpts,
		);
		if (
			verification.observed &&
			(verification.status === "verified" ||
				isReadOnlyCanonical(verification.observed))
		) {
			await upsertResourceRecords("events", [verification.observed]);
		}
		if (isReadOnlyCanonical(verification.observed)) {
			verification.status = "mismatch";
			verification.differingFields.push("read_only");
			verification.error = `Event "${event.id}" is read-only; further mutations are refused`;
		}
		verifications.set(event.id, verification);
	}
	outputMutation({
		command: `event attendees ${mode}`,
		json: args.json === true,
		receipts,
		verifications,
		result:
			verifications.get(event.id)?.status === "verified"
				? verifications.get(event.id)?.observed
				: null,
	});
}

export const attendeeAddCommand = defineCommand({
	meta: {
		name: "add",
		description: "Add attendee emails to a timed Google event",
	},
	args: {
		...dryRunArgs,
		id: {
			type: "positional",
			description: "Event id or unique id prefix",
			required: true,
		},
		email: {
			type: "positional",
			description: "Attendee email; additional emails may follow",
			required: true,
		},
		"send-updates": {
			type: "string",
			description: "Guest notification mode: none (default, silent) or all",
		},
		verify: verifyFlag,
		json: {
			type: "boolean",
			description: "Output versioned mutation receipts as JSON",
		},
	},
	run: async (context) => {
		await runAttendeeCommand(context.args as Record<string, unknown>, "add");
	},
});

export const attendeeRemoveCommand = defineCommand({
	meta: {
		name: "remove",
		description: "Remove attendee emails from a timed Google event",
	},
	args: {
		...dryRunArgs,
		id: {
			type: "positional",
			description: "Event id or unique id prefix",
			required: true,
		},
		email: {
			type: "positional",
			description: "Attendee email; additional emails may follow",
			required: true,
		},
		"send-updates": {
			type: "string",
			description: "Guest notification mode: none (default, silent) or all",
		},
		verify: verifyFlag,
		json: {
			type: "boolean",
			description: "Output versioned mutation receipts as JSON",
		},
	},
	run: async (context) => {
		await runAttendeeCommand(context.args as Record<string, unknown>, "remove");
	},
});

const eventAttendeesCommand = defineCommand({
	meta: {
		name: "attendees",
		description: "Manage attendee emails on timed Google events",
	},
	subCommands: {
		add: attendeeAddCommand,
		remove: attendeeRemoveCommand,
	},
});

export const eventCommand = defineCommand({
	meta: {
		name: "event",
		description: "Manage Google calendar events through Akiflow",
	},
	subCommands: {
		create: createEventCommand,
		update: eventUpdateCommand,
		delete: eventDeleteCommand,
		attendees: eventAttendeesCommand,
	},
});
