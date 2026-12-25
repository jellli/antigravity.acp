import { ALLOW_ALL_MODE } from "./contract.ts";

export type ModeMessageKey =
	| "modeAllowAll"
	| "modeAllowAllShort"
	| "modeAllowAllDesc"
	| "modeAskDefault"
	| "modeAskDefaultShort"
	| "modeAskDefaultDesc"
	| "modeAcceptEdits"
	| "modeAcceptEditsShort"
	| "modeAcceptEditsDesc"
	| "modeAuto"
	| "modeAutoShort"
	| "modeAutoDesc"
	| "modePlan"
	| "modePlanShort"
	| "modePlanDesc";

type Translator = (key: ModeMessageKey) => string;

export type ModeEntry = {
	readonly value: string;
	readonly name: string;
};

type CanonicalMode = "default" | "accept-edits" | "auto" | "plan" | "allow-all";

function canonicalMode(entry: ModeEntry): CanonicalMode | undefined {
	const value = entry.value.trim().toLowerCase();
	const name = entry.name.trim().toLowerCase();
	if (value === ALLOW_ALL_MODE || value === "allow_all" || value === "allowall" || value === "yolo") {
		return "allow-all";
	}
	if (value === "" || value === "default" || value === "ask") {
		return "default";
	}
	if (value === "accept-edits" || value === "acceptedits" || value === "accept_edits" || name === "accept edits") {
		return "accept-edits";
	}
	if (value === "auto" || name === "auto") {
		return "auto";
	}
	if (value === "plan" || name === "plan") {
		return "plan";
	}
	return undefined;
}

export function isDangerMode(entry: ModeEntry): boolean {
	return canonicalMode(entry) === "allow-all";
}

export function getModeLabel(entry: ModeEntry, t: Translator): string {
	switch (canonicalMode(entry)) {
		case "default":
			return t("modeAskDefault");
		case "accept-edits":
			return t("modeAcceptEdits");
		case "auto":
			return t("modeAuto");
		case "plan":
			return t("modePlan");
		case "allow-all":
			return t("modeAllowAll");
		default:
			return entry.name;
	}
}

export function getModeShortLabel(entry: ModeEntry, t: Translator): string {
	switch (canonicalMode(entry)) {
		case "default":
			return t("modeAskDefaultShort");
		case "accept-edits":
			return t("modeAcceptEditsShort");
		case "auto":
			return t("modeAutoShort");
		case "plan":
			return t("modePlanShort");
		case "allow-all":
			return t("modeAllowAllShort");
		default:
			return entry.name;
	}
}

export function getModeDescription(entry: ModeEntry, t: Translator): string | undefined {
	switch (canonicalMode(entry)) {
		case "default":
			return t("modeAskDefaultDesc");
		case "accept-edits":
			return t("modeAcceptEditsDesc");
		case "auto":
			return t("modeAutoDesc");
		case "plan":
			return t("modePlanDesc");
		case "allow-all":
			return t("modeAllowAllDesc");
		default:
			return undefined;
	}
}
