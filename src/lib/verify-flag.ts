import { cachedSyncToken, type Resource } from "./cache";
import type { VerificationOptions } from "./verification";

export const verifyFlag = {
	type: "boolean" as const,
	description: "Confirm with fresh Akiflow reads (default timeout 15000ms)",
};

export function verificationOptions(): VerificationOptions {
	return { timeoutMs: 15000, pollIntervalMs: 1500 };
}

/**
 * Verification options with the resource's cached sync token captured as
 * the delta baseline. Call this BEFORE submitting the mutation being
 * verified; the token marks the pre-mutation server state, so the change
 * is guaranteed to appear in a later delta scan once it is visible.
 */
export async function verificationOptionsWithBaseline(
	resource: Resource,
): Promise<VerificationOptions> {
	const baselineSyncToken = await cachedSyncToken(resource);
	return {
		...verificationOptions(),
		...(baselineSyncToken ? { baselineSyncToken } : {}),
	};
}
