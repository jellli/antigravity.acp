// Native Pi Roam UI components for the ACP-to-Stream chat bridge:
// - `antigravityStepCard`: renders `agy acp` tool calls & colored diffs inside Pi Roam's native Transcript
// - `AntigravityPermissionForm`: renders `agy acp` approval requests natively inside chat & Inbox
// - `NativeChatModePicker`: renders the permission mode dropdown + quick Settings button beside the Model Picker

import { Button, Dropdown, Popover } from "@earendil-works/elanor-react";
import { checkValue, PI_WORKSPACE, type Static, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { ConversationChoice } from "@earendil-works/pi-roam/v1/sessions";
import {
	ErrorLine,
	KeyboardArrowDownIcon,
	RefreshIcon,
	type RequestFormProps,
	SettingsIcon,
	useAction,
	useHeld,
	useLinks,
	useMessages,
	usePopup,
	useThing,
	useThings,
	useWorkspace,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import type {
	CardCall,
	ComposerButtonProps,
	Label,
	ToolCall,
	ToolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useMemo, useState } from "react";
import {
	ALLOW_ALL_MODE,
	type AntigravityConfigId,
	AntigravityConfigKind,
	type AntigravityPermissionRequest,
	StepArgs,
	type StepToolKind,
} from "../contract.ts";
import { messages } from "../messages.ts";
import {
	getModeDescription,
	getModeLabel,
	getModeShortLabel,
	isDangerMode,
	type ModeMessageKey,
} from "../mode-display.ts";
import {
	formatResetTime,
	formatUpdatedClock,
	lowestRemainingBucket,
	remainingPercent,
	usageSeverity,
} from "../usage-display.ts";
import styles from "./native-ui.module.css";

const STEP_KIND_MAP = {
	read: "read",
	edit: "edit",
	run: "command",
	search: "search",
	other: "tool",
} as const satisfies Record<StepToolKind, Label["kind"]>;

function parseStepArgs({ args }: CardCall): StepArgs | undefined {
	return args.kind === "object" && checkValue(StepArgs, args.value) === undefined
		? (args.value as StepArgs)
		: undefined;
}

function looksLikeDiff(text: string): boolean {
	return text.includes("\n--- ") || text.startsWith("--- ") || text.includes("\n+++ ");
}

export const antigravityStepCard: ToolCard = {
	describe: (call: CardCall): Label => {
		const args = parseStepArgs(call);
		const title = args?.title ?? "";
		return title === ""
			? { kind: "tool", verb: messages.message("stepDefaultLabel") }
			: { kind: STEP_KIND_MAP[args?.kind ?? "other"], verb: messages.message("stepRunning", title), object: title };
	},
	summary: (count: number) => ({ message: messages.message("stepSummary", count), count }),
	input: () => null,
	detail: ({ call }: { call: ToolCall }) => {
		if (!call.output) return null;
		if (looksLikeDiff(call.output)) {
			return (
				<div className={styles.diffBox}>
					{call.output.split("\n").map((line, i) => {
						const cls =
							line.startsWith("+") && !line.startsWith("+++")
								? styles.diffAdd
								: line.startsWith("-") && !line.startsWith("---")
									? styles.diffDel
									: line.startsWith("---") || line.startsWith("+++") || line.startsWith("@@")
										? styles.diffMeta
										: styles.diffLine;
						return (
							<div className={cls} key={`${i}-${line.slice(0, 16)}`}>
								{line || " "}
							</div>
						);
					})}
				</div>
			);
		}
		return <pre className={styles.toolPre}>{call.output}</pre>;
	},
};

type PermFormProps = RequestFormProps<
	Static<typeof AntigravityPermissionRequest.input>,
	Static<typeof AntigravityPermissionRequest.answer>
>;

export function AntigravityPermissionForm(form: PermFormProps) {
	const { input, canAnswer, pending, refreshing, status } = form;
	const { title, detail, answers } = input;
	const [error, setError] = useState<string>();
	const warnings = answers.map((a) => a.warning).filter((w): w is string => Boolean(w));

	return (
		<div className={styles.permissionRoot} data-antigravity-native-permission={status}>
			{status === "open" && detail && detail !== title ? <pre className={styles.toolPre}>{detail}</pre> : null}
			{status === "open" && warnings.length > 0 ? (
				<div className={styles.permissionWarning} role="alert">
					<span aria-hidden="true" className={styles.permissionWarningIcon}>
						<WarningIcon size={14} />
					</span>
					<span>{warnings.join(" ")}</span>
				</div>
			) : null}
			{error ? <ErrorLine text={error} /> : null}
			{status === "open" ? (
				<div className={styles.permissionActions}>
					{answers.map(({ id, name, allows }) => (
						<Button
							density="compact"
							disabled={!canAnswer || pending || refreshing}
							hierarchy={allows ? "primary" : "secondary"}
							key={id}
							onClick={() => {
								setError(undefined);
								void form.answer({ choice: id }).catch((err: unknown) => {
									setError(err instanceof Error ? err.message : String(err));
								});
							}}
						>
							{name}
						</Button>
					))}
				</div>
			) : null}
		</div>
	);
}

const CHOICE_MODEL = ["model"] as const;
const CONFIG_MODES = ["mode", "modes"] as const;
const CONFIG_USAGE = ["config", "usage"] as const;
const WORKSPACE_INFO = ["info"] as const;
const SETTINGS_FACE = { kind: "settings" } as const;

export function NativeChatModePicker({ where: { workspace, session, conversation } }: ComposerButtonProps) {
	const params = useMemo(
		() => (session === undefined || conversation === undefined ? undefined : { session, conversation }),
		[session, conversation],
	);
	const choice = useHeld(ConversationChoice, params, CHOICE_MODEL);
	const providerId = choice.kind === "ready" ? choice.held.data.model?.provider : undefined;
	const configs = useThings(workspace, { kind: AntigravityConfigKind });
	const matched = configs.kind === "ready" ? configs.rows.find((row) => row.thing === providerId) : undefined;
	if (!matched) return null;
	return <ModePickerControl thing={matched.thing as AntigravityConfigId} workspace={workspace} />;
}

function ModePickerControl({
	workspace,
	thing,
}: {
	readonly workspace: WorkspaceId;
	readonly thing: AntigravityConfigId;
}) {
	const { t } = useMessages(messages);
	const links = useLinks();
	const popup = usePopup();
	const hold = useThing(AntigravityConfigKind, workspace, thing, CONFIG_MODES);
	const piHold = useWorkspace(PI_WORKSPACE, WORKSPACE_INFO);
	const piWorkspace = piHold.kind === "ready" ? piHold.held.data.info.workspace : undefined;
	const action = useAction(hold.kind === "ready" ? hold.held : undefined);

	if (hold.kind !== "ready") return null;
	const { mode, modes } = hold.held.data;
	const configure = hold.held.can.configure;
	if (modes.length === 0) return null;

	const current = modes.find((m) => m.value === mode);
	const currentDanger = current ? isDangerMode(current) : mode === ALLOW_ALL_MODE;
	const translate = (key: ModeMessageKey) => t(key);

	const regularModes = modes.filter((m) => !isDangerMode(m));
	const dangerModes = modes.filter((m) => isDangerMode(m));

	const renderModeItem = (entry: { readonly value: string; readonly name: string }) => {
		const danger = isDangerMode(entry);
		const description = getModeDescription(entry, translate);
		return (
			<Dropdown.Item key={entry.value} value={entry.value}>
				<Dropdown.ItemText>
					<span className={styles.modeItemContent}>
						<span className={`${styles.modeItemTitleRow} ${danger ? styles.modeItemTitleDanger : ""}`}>
							{danger ? (
								<span aria-hidden="true" className={styles.modeTriggerWarnIcon}>
									<WarningIcon size={14} />
								</span>
							) : null}
							<span>{getModeLabel(entry, translate)}</span>
						</span>
						{description ? <span className={styles.modeItemDesc}>{description}</span> : null}
					</span>
				</Dropdown.ItemText>
				<Dropdown.ItemIndicator />
			</Dropdown.Item>
		);
	};

	return (
		<span className={styles.modeBar}>
			<Dropdown.Root
				disabled={configure === undefined || action.pending}
				onOpenChange={(open) => popup.onOpenChange(open)}
				onValueChange={(next) => {
					if (next === null || next === mode || configure === undefined) return;
					void action.run((ctx) => configure.setMode({ mode: next }, ctx));
				}}
				open={popup.open}
				value={mode}
			>
				<Dropdown.Trigger
					aria-label={t("modeLabel")}
					className={
						currentDanger ? `${styles.modeTriggerBtn} ${styles.modeTriggerDanger}` : styles.modeTriggerBtn
					}
					data-antigravity-native-mode={mode}
					density="compact"
					title={action.error ?? (current ? getModeLabel(current, translate) : mode)}
					variant="ghost"
				>
					<Dropdown.Value>
						{() => (
							<span className={styles.modeTrigger}>
								{currentDanger ? (
									<span aria-hidden="true" className={styles.modeTriggerWarnIcon}>
										<WarningIcon size={13} />
									</span>
								) : null}
								<span className={styles.modeTriggerText}>
									{current ? getModeShortLabel(current, translate) : mode}
								</span>
								<span aria-hidden="true" className={styles.modeTriggerIcon}>
									<KeyboardArrowDownIcon size={13} />
								</span>
							</span>
						)}
					</Dropdown.Value>
				</Dropdown.Trigger>
				<Dropdown.Portal>
					<Dropdown.Positioner>
						<Dropdown.Popup className={styles.modePopup}>
							<Dropdown.List>
								{regularModes.map(renderModeItem)}
								{regularModes.length > 0 && dangerModes.length > 0 ? (
									<div aria-hidden="true" className={styles.modeSeparator} />
								) : null}
								{dangerModes.map(renderModeItem)}
							</Dropdown.List>
						</Dropdown.Popup>
					</Dropdown.Positioner>
				</Dropdown.Portal>
			</Dropdown.Root>
			<UsagePopoverControl thing={thing} workspace={workspace} />
			{piWorkspace && (
				<button
					aria-label={t("openSettings")}
					className={styles.settingsBtn}
					onClick={() => links.open({ kind: "thing", workspace: piWorkspace, thing }, SETTINGS_FACE)}
					title={t("openSettings")}
					type="button"
				>
					<SettingsIcon size={15} />
				</button>
			)}
		</span>
	);
}

function UsagePopoverControl({
	workspace,
	thing,
}: {
	readonly workspace: WorkspaceId;
	readonly thing: AntigravityConfigId;
}) {
	const { t } = useMessages(messages);
	const popup = usePopup();
	const hold = useThing(AntigravityConfigKind, workspace, thing, CONFIG_USAGE);
	const action = useAction(hold.kind === "ready" ? hold.held : undefined);

	if (hold.kind !== "ready") return null;
	const { config, usage } = hold.held.data;
	if (!config.showUsage) return null;

	const configure = hold.held.can.configure;
	const lowest = lowestRemainingBucket(usage.groups);
	const lowestPct = lowest ? remainingPercent(lowest.remainingFraction) : undefined;
	const severity = lowest ? usageSeverity(lowest.remainingFraction) : undefined;
	const dotClass =
		severity === "critical"
			? `${styles.usageDot} ${styles.usageDotCritical}`
			: severity === "warn"
				? `${styles.usageDot} ${styles.usageDotWarn}`
				: severity === "ok"
					? styles.usageDot
					: `${styles.usageDot} ${styles.usageDotIdle}`;

	const handleOpenChange = (open: boolean) => {
		popup.onOpenChange(open);
		if (!open || !configure) return;
		const stale = usage.updatedAt <= 0 || Date.now() - usage.updatedAt >= 60_000;
		if (usage.status === "idle" || stale) {
			void action.run((ctx) => configure.refreshUsage({ force: false }, ctx));
		}
	};

	return (
		<Popover.Root onOpenChange={handleOpenChange} open={popup.open}>
			<Popover.Trigger
				aria-label={t("usageBadgeTitle")}
				className={styles.usageTrigger}
				data-antigravity-usage-badge=""
				title={t("usageBadgeTitle")}
			>
				<span aria-hidden="true" className={dotClass} />
				<span>{lowestPct !== undefined ? `${lowestPct}%` : t("usageLabel")}</span>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Positioner side="top" sideOffset={8}>
					<Popover.Popup className={styles.usagePopup}>
						<div className={styles.usagePopupHeader}>
							<span className={styles.usagePopupTitle}>{usage.planName || t("usageSectionTitle")}</span>
							{configure && config.authMethod === "oauth-personal" ? (
								<button
									className={styles.usageRefreshBtn}
									disabled={action.pending || usage.status === "loading"}
									onClick={() => void action.run((ctx) => configure.refreshUsage({ force: true }, ctx))}
									type="button"
								>
									<RefreshIcon size={13} />
									<span>{usage.status === "loading" ? t("usageRefreshing") : t("usageRefresh")}</span>
								</button>
							) : null}
						</div>

						{usage.status === "unsupported" ? (
							<div className={styles.usagePopupMeta}>{t("usageUnsupported")}</div>
						) : usage.status === "error" && usage.error ? (
							<ErrorLine text={usage.error} />
						) : usage.groups.length === 0 ? (
							<div className={styles.usagePopupMeta}>
								{usage.status === "loading" ? t("usageRefreshing") : t("usageEmpty")}
							</div>
						) : (
							<div className={styles.usagePopupGroups}>
								{usage.groups.map((group) => (
									<div className={styles.usagePopupGroup} key={group.id}>
										{usage.groups.length > 1 || group.label !== "Quota" ? (
											<div className={styles.usagePopupGroupTitle}>{group.label}</div>
										) : null}
										{group.buckets.map((bucket) => {
											const pct = remainingPercent(bucket.remainingFraction);
											const sev = usageSeverity(bucket.remainingFraction);
											const fillClass =
												sev === "critical"
													? `${styles.usagePopupFill} ${styles.usagePopupFillCritical}`
													: sev === "warn"
														? `${styles.usagePopupFill} ${styles.usagePopupFillWarn}`
														: styles.usagePopupFill;
											const resetLabel = formatResetTime(bucket.resetTime, {
												resetSoon: () => t("usageResetSoon"),
												resetInMinutes: (m) => t("usageResetInMinutes", m),
												resetInHours: (h, m) => t("usageResetInHours", h, m),
												resetInDays: (d, h) => t("usageResetInDays", d, h),
												resetAt: (time) => t("usageResetAt", time),
											});
											return (
												<div className={styles.usagePopupBucket} key={`${group.id}:${bucket.id}`}>
													<div className={styles.usagePopupBucketRow}>
														<span>{bucket.label}</span>
														<span className={styles.usagePopupBucketPct}>{t("usageRemaining", pct)}</span>
													</div>
													<div
														aria-label={bucket.label}
														aria-valuemax={100}
														aria-valuemin={0}
														aria-valuenow={pct}
														className={styles.usagePopupTrack}
														role="progressbar"
													>
														<div className={fillClass} style={{ width: `${pct}%` }} />
													</div>
													{resetLabel ? <span className={styles.usagePopupMeta}>{resetLabel}</span> : null}
												</div>
											);
										})}
									</div>
								))}
							</div>
						)}

						{usage.updatedAt > 0 ? (
							<div className={styles.usagePopupMeta}>
								{t("usageUpdatedAt", formatUpdatedClock(usage.updatedAt))}
							</div>
						) : null}
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	);
}
