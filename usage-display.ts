import type { UsageBucket, UsageGroup } from "./contract.ts";

export function remainingPercent(fraction: number): number {
	const clamped = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
	return Math.round(clamped * 100);
}

export function lowestRemainingBucket(groups: readonly UsageGroup[]): UsageBucket | undefined {
	let lowest: UsageBucket | undefined;
	for (const group of groups) {
		for (const bucket of group.buckets) {
			if (!lowest || bucket.remainingFraction < lowest.remainingFraction) {
				lowest = bucket;
			}
		}
	}
	return lowest;
}

export function usageSeverity(fraction: number): "ok" | "warn" | "critical" {
	if (fraction <= 0.1) return "critical";
	if (fraction <= 0.25) return "warn";
	return "ok";
}

export interface UsageTimeFormatters {
	readonly resetSoon: () => string;
	readonly resetInMinutes: (m: number) => string;
	readonly resetInHours: (h: number, m: number) => string;
	readonly resetInDays: (d: number, h: number) => string;
	readonly resetAt: (time: string) => string;
}

export function formatResetTime(raw: string, fmt: UsageTimeFormatters, nowMs = Date.now()): string {
	if (!raw) return "";
	const parsed = Date.parse(raw);
	if (Number.isNaN(parsed)) return fmt.resetAt(raw);
	const diffMs = parsed - nowMs;
	if (diffMs <= 60_000) return fmt.resetSoon();
	const totalMinutes = Math.ceil(diffMs / 60_000);
	if (totalMinutes < 60) return fmt.resetInMinutes(totalMinutes);
	const totalHours = Math.floor(totalMinutes / 60);
	const remMinutes = totalMinutes % 60;
	if (totalHours < 24) return fmt.resetInHours(totalHours, remMinutes);
	const days = Math.floor(totalHours / 24);
	const remHours = totalHours % 24;
	return fmt.resetInDays(days, remHours);
}

export function formatUpdatedClock(epochMs: number): string {
	if (!epochMs || epochMs <= 0) return "";
	try {
		return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(new Date(epochMs));
	} catch {
		return new Date(epochMs).toISOString().slice(11, 16);
	}
}
