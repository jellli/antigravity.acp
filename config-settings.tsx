// Unified global Antigravity Settings page (`AntigravityConfigKind`):
// Handles in-app Google sign-in (`agy acp --login`), connection testing, model discovery,
// proxy configuration, profile isolation, and global defaults for all Antigravity threads.

import { Button, Input, Text } from "@earendil-works/elanor-react";
import { PI_WORKSPACE } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
	CheckIcon,
	ChevronRightIcon,
	ErrorIcon,
	ErrorLine,
	LogoutIcon,
	OpenInNewIcon,
	PickRow,
	RefreshIcon,
	RowHeading,
	RowList,
	RowNote,
	SwitchRow,
	type ThingSettingsProps,
	useAction,
	useMessages,
	useThings,
	ValueRow,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import { useMachines } from "@earendil-works/pi-roam/v1/web/environments";
import { useEffect, useId, useRef, useState } from "react";
import styles from "./config-settings.module.css";
import {
	ALLOW_ALL_MODE,
	type AntigravityConfigKind,
	type AuthMethod,
	type ConfigStatus,
	type DeviceSnapshot,
	type ProfileMode,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { getModeLabel, type ModeMessageKey } from "./mode-display.ts";

export const CONFIG_READ = ["config", "devices"] as const;
const LOCAL_MACHINE_KEY = "local";

function configStatusKey(status: ConfigStatus) {
	switch (status) {
		case "unknown":
			return "statusUnknown" as const;
		case "checking":
			return "statusChecking" as const;
		case "ready":
			return "statusReady" as const;
		case "auth_required":
			return "statusAuthRequired" as const;
		case "missing":
			return "statusMissing" as const;
		case "error":
			return "statusError" as const;
	}
}

function statusDotClass(status: ConfigStatus): string {
	switch (status) {
		case "ready":
			return styles.statusDotReady;
		case "checking":
			return styles.statusDotChecking;
		case "auth_required":
			return styles.statusDotAuth;
		case "missing":
		case "error":
			return styles.statusDotError;
		default:
			return styles.statusDotUnknown;
	}
}

function CopyPathButton({ label, value }: { label: string; value: string }) {
	const { t } = useMessages(messages);
	const [copied, setCopied] = useState(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	useEffect(() => {
		return () => {
			if (timerRef.current) clearTimeout(timerRef.current);
		};
	}, []);

	const onCopy = async () => {
		try {
			await navigator.clipboard.writeText(value);
			setCopied(true);
			if (timerRef.current) clearTimeout(timerRef.current);
			timerRef.current = setTimeout(() => setCopied(false), 1500);
		} catch {
			setCopied(false);
		}
	};

	return (
		<button
			aria-label={`${t("cfgCopyButton")} ${label}`}
			className={styles.copyBtn}
			onClick={() => void onCopy()}
			type="button"
		>
			{copied ? <CheckIcon /> : null}
			<span>{copied ? t("cfgCopiedButton") : t("cfgCopyButton")}</span>
		</button>
	);
}

export function ConfigStatusLine({ held }: ThingSettingsProps<typeof AntigravityConfigKind, typeof CONFIG_READ>) {
	const { t } = useMessages(messages);
	const { config } = held.data;
	const parts: string[] = [t(configStatusKey(config.status))];
	if (config.status === "ready" && config.agentVersion) {
		parts.push(`agy ${config.agentVersion}`);
	}
	if (config.status === "ready" && config.models.length > 0) {
		parts.push(t("cfgModelsCount", config.models.length));
	}
	return <Text>{parts.join(" · ")}</Text>;
}

export function AntigravityGlobalSettings({
	held,
	readOnly,
}: ThingSettingsProps<typeof AntigravityConfigKind, typeof CONFIG_READ>) {
	const { t } = useMessages(messages);
	const { config, devices } = held.data;
	const manage = readOnly ? undefined : held.can.configure;
	const action = useAction(held);
	const machinesHold = useMachines(PI_WORKSPACE);
	const thisDeviceHold = useThings(PI_WORKSPACE, { kind: ThisDevice });
	const thisDeviceId = thisDeviceHold.kind === "ready" ? thisDeviceHold.rows[0]?.thing : undefined;
	const machineRows = machinesHold.kind === "ready" ? machinesHold.rows : [];
	const remoteMachineRows = machineRows.filter((m) => m.machine !== thisDeviceId);
	const hasRemoteMachines = remoteMachineRows.length > 0;

	const [selectedMachine, setSelectedMachine] = useState<string>(LOCAL_MACHINE_KEY);
	const isLocal = selectedMachine === LOCAL_MACHINE_KEY || selectedMachine === thisDeviceId;

	const storedRemote: DeviceSnapshot | undefined = isLocal
		? undefined
		: devices.find((d) => d.machine === selectedMachine);

	const active = isLocal
		? config
		: {
				authMethod: storedRemote?.authMethod ?? ("oauth-personal" as AuthMethod),
				profileMode: storedRemote?.profileMode ?? ("isolated" as ProfileMode),
				proxyUrl: storedRemote?.proxyUrl ?? "",
				binaryPath: storedRemote?.binaryPath ?? "",
				sandbox: storedRemote?.sandbox ?? false,
				status: storedRemote?.status ?? ("unknown" as ConfigStatus),
				statusDetail: storedRemote?.statusDetail ?? "",
				agentVersion: storedRemote?.agentVersion ?? "",
				resolvedBinary: storedRemote?.resolvedBinary ?? "",
				profileDir: storedRemote?.profileDir ?? "",
				models: storedRemote?.models ?? [],
				thinkingOptions: storedRemote?.thinkingOptions ?? [],
				modes: storedRemote?.modes ?? [],
				loginPhase: storedRemote?.loginPhase ?? ("idle" as const),
				loginUrl: storedRemote?.loginUrl ?? "",
				loginError: storedRemote?.loginError ?? "",
				checkedAt: storedRemote?.checkedAt ?? 0,
			};

	const proxyInputId = useId();
	const binaryInputId = useId();

	const [authMethod, setAuthMethod] = useState<AuthMethod>(active.authMethod);
	const [profileMode, setProfileMode] = useState<ProfileMode>(active.profileMode);
	const [proxyUrl, setProxyUrl] = useState(active.proxyUrl);
	const [binaryPath, setBinaryPath] = useState(active.binaryPath);
	const [sandbox, setSandbox] = useState(active.sandbox);
	const [showUsage, setShowUsage] = useState(config.showUsage);
	const [defaultModel, setDefaultModel] = useState(config.defaultModel);
	const [defaultThinking, setDefaultThinking] = useState(config.defaultThinking);
	const [defaultMode, setDefaultMode] = useState(config.defaultMode);
	const [loginCode, setLoginCode] = useState("");
	const [saved, setSaved] = useState(false);
	const [diagOpen, setDiagOpen] = useState(false);

	useEffect(() => {
		setAuthMethod(active.authMethod);
		setProfileMode(active.profileMode);
		setProxyUrl(active.proxyUrl);
		setBinaryPath(active.binaryPath);
		setSandbox(active.sandbox);
	}, [active.authMethod, active.profileMode, active.proxyUrl, active.binaryPath, active.sandbox]);

	const selectMachine = (machine: string) => {
		setSelectedMachine(machine);
		setLoginCode("");
	};

	useEffect(() => {
		setShowUsage(config.showUsage);
		setDefaultModel(config.defaultModel);
		setDefaultThinking(config.defaultThinking);
		setDefaultMode(config.defaultMode);
	}, [config.showUsage, config.defaultModel, config.defaultThinking, config.defaultMode]);

	const hasDeviceChanges =
		authMethod !== active.authMethod ||
		profileMode !== active.profileMode ||
		proxyUrl.trim() !== active.proxyUrl ||
		binaryPath.trim() !== active.binaryPath ||
		sandbox !== active.sandbox;

	const hasGlobalChanges =
		showUsage !== config.showUsage ||
		defaultModel !== config.defaultModel ||
		defaultThinking !== config.defaultThinking ||
		defaultMode !== config.defaultMode;

	const hasUnsavedChanges = hasDeviceChanges || hasGlobalChanges;

	useEffect(() => {
		if (!saved) return;
		const timer = setTimeout(() => setSaved(false), 2500);
		return () => clearTimeout(timer);
	}, [saved]);

	useEffect(() => {
		if (hasUnsavedChanges) setSaved(false);
	}, [hasUnsavedChanges]);

	const resetDraft = () => {
		setAuthMethod(active.authMethod);
		setProfileMode(active.profileMode);
		setProxyUrl(active.proxyUrl);
		setBinaryPath(active.binaryPath);
		setSandbox(active.sandbox);
		setShowUsage(config.showUsage);
		setDefaultModel(config.defaultModel);
		setDefaultThinking(config.defaultThinking);
		setDefaultMode(config.defaultMode);
	};

	const saveSettings = async (andCheck: boolean) => {
		if (!manage) return;
		setSaved(false);
		const result = await action.run(async (ctx) => {
			if (isLocal) {
				await manage.updateSettings(
					{
						authMethod,
						profileMode,
						proxyUrl: proxyUrl.trim(),
						binaryPath: binaryPath.trim(),
						sandbox,
						showUsage,
						defaultModel,
						defaultThinking,
						defaultMode,
					},
					ctx,
				);
				if (andCheck) await manage.checkConnection(ctx);
			} else {
				if (hasGlobalChanges) {
					await manage.updateSettings({ showUsage, defaultModel, defaultThinking, defaultMode }, ctx);
				}
				if (hasDeviceChanges) {
					await manage.updateDeviceSettings(
						{
							machine: selectedMachine,
							patch: {
								authMethod,
								profileMode,
								proxyUrl: proxyUrl.trim(),
								binaryPath: binaryPath.trim(),
								sandbox,
							},
						},
						ctx,
					);
				}
				if (andCheck) await manage.checkDeviceConnection({ machine: selectedMachine }, ctx);
			}
		});
		if (result.kind === "done") setSaved(true);
	};

	const recheckConnection = async () => {
		if (!manage || hasUnsavedChanges) return;
		await action.run((ctx) =>
			isLocal ? manage.checkConnection(ctx) : manage.checkDeviceConnection({ machine: selectedMachine }, ctx),
		);
	};

	const startGoogleLogin = async () => {
		if (!manage) return;
		setLoginCode("");
		await action.run(async (ctx) => {
			const loginPatch = {
				authMethod: "oauth-personal" as const,
				profileMode: "isolated" as const,
				proxyUrl: proxyUrl.trim(),
				binaryPath: binaryPath.trim(),
			};
			if (hasDeviceChanges) {
				if (isLocal) await manage.updateSettings(loginPatch, ctx);
				else await manage.updateDeviceSettings({ machine: selectedMachine, patch: loginPatch }, ctx);
			}
			if (isLocal) await manage.startLogin(ctx);
			else await manage.startDeviceLogin({ machine: selectedMachine }, ctx);
		});
	};

	const submitGoogleCode = async () => {
		if (!manage) return;
		const trimmed = loginCode.trim();
		if (!trimmed) return;
		const result = await action.run((ctx) =>
			isLocal
				? manage.submitLoginCode({ code: trimmed }, ctx)
				: manage.submitDeviceLoginCode({ machine: selectedMachine, code: trimmed }, ctx),
		);
		if (result.kind === "done") {
			setLoginCode("");
		}
	};

	const cancelGoogleLogin = async () => {
		if (!manage) return;
		await action.run((ctx) =>
			isLocal ? manage.cancelLogin(ctx) : manage.cancelDeviceLogin({ machine: selectedMachine }, ctx),
		);
	};

	const logoutActive = async () => {
		if (!manage) return;
		await action.run((ctx) =>
			isLocal ? manage.logout(ctx) : manage.logoutDevice({ machine: selectedMachine }, ctx),
		);
	};

	const canInAppLogin = authMethod === "oauth-personal" && profileMode === "isolated";
	const hasDiagnostics =
		Boolean(active.resolvedBinary) || (active.profileMode === "isolated" && Boolean(active.profileDir));

	const modelOptions = [
		{ value: "", label: t("cfgFollowCliDefault") },
		...active.models.map((m) => ({ value: m.value, label: m.name })),
	];
	const thinkingOptions = [
		{ value: "", label: t("cfgFollowCliDefault") },
		...active.thinkingOptions.map((o) => ({ value: o.value, label: o.name })),
	];
	const translate = (key: ModeMessageKey) => t(key);
	const modeOptions = [
		{ value: "", label: t("modeAskDefault") },
		...active.modes
			.filter((o) => o.value !== "" && o.value !== "default" && o.value !== ALLOW_ALL_MODE)
			.map((o) => ({ value: o.value, label: getModeLabel(o, translate) })),
		{ value: ALLOW_ALL_MODE, label: t("modeAllowAll") },
	];
	const authLabelOf = (method: AuthMethod) => {
		switch (method) {
			case "oauth-personal":
				return t("authPersonal");
			case "gemini-api-key":
				return t("authApiKey");
			case "agent-platform":
				return t("authPlatform");
		}
	};
	const profileLabelOf = (mode: ProfileMode) => (mode === "isolated" ? t("profileIsolated") : t("profileSystem"));
	const readOnlyModeLabel = defaultMode
		? getModeLabel(
				config.modes.find((o) => o.value === defaultMode) ?? { value: defaultMode, name: defaultMode },
				translate,
			)
		: t("modeAskDefault");

	return (
		<div className={styles.root}>
			{hasRemoteMachines ? (
				<section className={styles.section} data-antigravity-device-switcher="">
					<RowHeading>{t("cfgSectionDevices")}</RowHeading>
					<div className={styles.deviceStrip}>
						<button
							className={`${styles.deviceChip} ${isLocal ? styles.deviceChipActive : ""}`}
							data-antigravity-device={LOCAL_MACHINE_KEY}
							onClick={() => selectMachine(LOCAL_MACHINE_KEY)}
							type="button"
						>
							<span aria-hidden="true" className={`${styles.statusDot} ${statusDotClass(config.status)}`} />
							<span className={styles.deviceChipName}>{t("cfgDeviceThisDevice")}</span>
							<span className={styles.deviceChipBadge}>{t("cfgDeviceLocalBadge")}</span>
						</button>
						{remoteMachineRows.map((row) => {
							const devState = devices.find((d) => d.machine === row.machine);
							const activeChip = selectedMachine === row.machine;
							const offline = row.status !== "ready";
							return (
								<button
									className={`${styles.deviceChip} ${activeChip ? styles.deviceChipActive : ""}`}
									data-antigravity-device={row.machine}
									key={row.machine}
									onClick={() => selectMachine(row.machine)}
									type="button"
								>
									<span
										aria-hidden="true"
										className={`${styles.statusDot} ${offline ? styles.statusDotUnknown : statusDotClass(devState?.status ?? "unknown")}`}
									/>
									<span className={styles.deviceChipName}>{row.name}</span>
									<span className={styles.deviceChipBadge}>
										{offline ? t("cfgDeviceOffline") : t("cfgDeviceRemoteBadge")}
									</span>
								</button>
							);
						})}
					</div>
					<RowNote>{t("cfgDeviceNote")}</RowNote>
				</section>
			) : null}

			<section className={styles.section}>
				<RowHeading>{t("cfgSectionAccount")}</RowHeading>
				<div className={styles.card} data-antigravity-config-status={active.status}>
					<div className={styles.statusHeader}>
						<div className={styles.statusIdentity}>
							<span aria-hidden="true" className={`${styles.statusDot} ${statusDotClass(active.status)}`} />
							<span className={styles.statusLabel}>{t(configStatusKey(active.status))}</span>
						</div>

						{manage ? (
							<div className={styles.statusActions}>
								<button
									className={styles.secondaryBtn}
									data-antigravity-check-connection=""
									disabled={action.pending || active.status === "checking" || hasUnsavedChanges}
									onClick={() => void recheckConnection()}
									title={hasUnsavedChanges ? t("cfgTestDirtyHint") : undefined}
									type="button"
								>
									<span className={active.status === "checking" ? styles.spinnerIcon : undefined}>
										<RefreshIcon />
									</span>
									<span>{t("cfgTestButton")}</span>
								</button>

								{canInAppLogin && active.loginPhase !== "waiting_code" && active.loginPhase !== "verifying" ? (
									active.status === "ready" ? (
										<>
											<span aria-hidden="true" className={styles.actionDivider} />
											<button
												className={styles.dangerGhostBtn}
												disabled={action.pending}
												onClick={() => void logoutActive()}
												type="button"
											>
												<LogoutIcon />
												<span>{t("cfgSignOutButton")}</span>
											</button>
										</>
									) : (
										<Button
											data-antigravity-start-login=""
											density="compact"
											disabled={action.pending}
											onClick={() => void startGoogleLogin()}
										>
											{t("cfgSignInButton")}
										</Button>
									)
								) : null}
							</div>
						) : null}
					</div>

					<div className={styles.metaRow}>
						{active.agentVersion ? (
							<div className={styles.metaItem}>
								<span className={styles.metaKey}>{t("cfgMetaVersion")}</span>
								<span className={styles.metaValue}>{`agy ${active.agentVersion}`}</span>
							</div>
						) : null}
						{active.status === "ready" && active.models.length > 0 ? (
							<div className={styles.metaItem}>
								<span className={styles.metaKey}>{t("cfgMetaModels")}</span>
								<span className={styles.metaValue}>{active.models.length}</span>
							</div>
						) : null}
						<div className={styles.metaItem}>
							<span className={styles.metaKey}>{t("cfgMetaProfile")}</span>
							<span className={styles.metaValue}>
								{active.profileMode === "isolated" ? t("cfgMetaProfileIsolated") : t("cfgMetaProfileSystem")}
							</span>
						</div>
					</div>

					{active.statusDetail && active.status !== "ready" ? (
						<div className={styles.statusMessage} role="alert">
							<span aria-hidden="true" className={styles.statusMessageIcon}>
								<ErrorIcon />
							</span>
							<span>{active.statusDetail}</span>
						</div>
					) : null}

					{active.loginPhase === "starting" ? <Text style={{ opacity: 0.8 }}>{t("cfgLoginStarting")}</Text> : null}

					{active.loginPhase === "waiting_code" && active.loginUrl ? (
						<div className={styles.loginFlow} data-antigravity-login-flow="">
							<div className={styles.loginStepText}>{t("cfgLoginStep1")}</div>
							<a className={styles.loginLink} href={active.loginUrl} rel="noreferrer" target="_blank">
								<OpenInNewIcon />
								<span>{t("cfgLoginOpenLink")}</span>
							</a>

							<div className={styles.loginStepText}>{t("cfgLoginStep2")}</div>
							<div className={styles.loginCodeRow}>
								<div className={styles.loginCodeField}>
									<Input
										aria-label={t("cfgLoginStep2")}
										autoCapitalize="none"
										autoComplete="off"
										className={styles.fieldInput}
										data-antigravity-login-code=""
										disabled={action.pending}
										onChange={(event) => setLoginCode(event.target.value)}
										onKeyDown={(event) => {
											if (event.key === "Enter") {
												event.preventDefault();
												void submitGoogleCode();
											}
										}}
										placeholder={t("cfgLoginCodePlaceholder")}
										spellCheck={false}
										value={loginCode}
									/>
								</div>
								{manage ? (
									<>
										<Button
											data-antigravity-submit-login=""
											disabled={action.pending || !loginCode.trim()}
											onClick={() => void submitGoogleCode()}
										>
											{t("cfgLoginSubmit")}
										</Button>
										<button
											className={styles.ghostBtn}
											disabled={action.pending}
											onClick={() => void cancelGoogleLogin()}
											type="button"
										>
											{t("cfgLoginCancel")}
										</button>
									</>
								) : null}
							</div>
						</div>
					) : null}

					{active.loginPhase === "verifying" ? (
						<Text style={{ opacity: 0.8 }}>{t("cfgLoginVerifying")}</Text>
					) : null}

					{active.loginError ? (
						<div className={styles.statusMessage} role="alert">
							<span aria-hidden="true" className={styles.statusMessageIcon}>
								<ErrorIcon />
							</span>
							<span>{active.loginError}</span>
						</div>
					) : null}
				</div>

				{!canInAppLogin ? <RowNote>{t("cfgSystemProfileNote")}</RowNote> : null}
			</section>

			<section className={styles.section}>
				<RowHeading>{t("cfgSectionDefaults")}</RowHeading>
				<div className={styles.rowCard}>
					<RowList>
						{manage ? (
							<>
								<PickRow
									label={t("cfgDefaultModel")}
									onPick={setDefaultModel}
									options={modelOptions}
									value={defaultModel}
								/>
								<PickRow
									label={t("cfgDefaultThinking")}
									onPick={setDefaultThinking}
									options={thinkingOptions}
									value={defaultThinking}
								/>
								<PickRow
									label={t("cfgDefaultMode")}
									onPick={setDefaultMode}
									options={modeOptions}
									value={defaultMode}
								/>
								<SwitchRow checked={sandbox} label={t("settingsSandbox")} onChange={setSandbox} />
								<SwitchRow checked={showUsage} label={t("settingsShowUsage")} onChange={setShowUsage} />
							</>
						) : (
							<>
								<ValueRow label={t("cfgDefaultModel")} value={defaultModel || t("cfgFollowCliDefault")} />
								<ValueRow label={t("cfgDefaultThinking")} value={defaultThinking || t("cfgFollowCliDefault")} />
								<ValueRow label={t("cfgDefaultMode")} value={readOnlyModeLabel} />
								<ValueRow
									label={t("settingsSandbox")}
									value={sandbox ? t("cfgSandboxOn") : t("cfgSandboxOff")}
								/>
								<ValueRow
									label={t("settingsShowUsage")}
									value={showUsage ? t("cfgSandboxOn") : t("cfgSandboxOff")}
								/>
							</>
						)}
					</RowList>
				</div>
				{!showUsage ? <RowNote>{t("usageDisabledNote")}</RowNote> : null}
				{defaultMode === ALLOW_ALL_MODE ? (
					<div className={styles.inlineHint}>
						<span aria-hidden="true" className={styles.inlineHintIcon}>
							<WarningIcon />
						</span>
						<span>{t("cfgModeAllowAllHint")}</span>
					</div>
				) : null}
			</section>

			<section className={styles.section}>
				<RowHeading>{t("cfgSectionRuntime")}</RowHeading>
				<div className={styles.rowCard}>
					<RowList>
						{manage ? (
							<>
								<PickRow
									label={t("settingsAuth")}
									onPick={setAuthMethod}
									options={[
										{ value: "oauth-personal", label: t("authPersonal") },
										{ value: "gemini-api-key", label: t("authApiKey") },
										{ value: "agent-platform", label: t("authPlatform") },
									]}
									value={authMethod}
								/>
								<PickRow
									label={t("cfgProfileMode")}
									onPick={setProfileMode}
									options={[
										{ value: "isolated", label: t("profileIsolated") },
										{ value: "system", label: t("profileSystem") },
									]}
									value={profileMode}
								/>
							</>
						) : (
							<>
								<ValueRow label={t("settingsAuth")} value={authLabelOf(authMethod)} />
								<ValueRow label={t("cfgProfileMode")} value={profileLabelOf(profileMode)} />
							</>
						)}
					</RowList>
				</div>

				{manage ? (
					<div className={styles.inputSection}>
						<div className={styles.field}>
							<label className={styles.fieldLabel} htmlFor={proxyInputId}>
								{t("cfgProxyUrl")}
							</label>
							<Input
								autoCapitalize="none"
								autoComplete="off"
								className={styles.fieldInput}
								disabled={action.pending}
								id={proxyInputId}
								inputMode="url"
								onChange={(event) => setProxyUrl(event.target.value)}
								placeholder={t("cfgProxyPlaceholder")}
								spellCheck={false}
								value={proxyUrl}
							/>
							<span className={styles.fieldHelper}>{t("cfgProxyNote")}</span>
						</div>

						<div className={styles.field}>
							<label className={styles.fieldLabel} htmlFor={binaryInputId}>
								{t("cfgBinaryPath")}
							</label>
							<Input
								className={styles.fieldInput}
								disabled={action.pending}
								id={binaryInputId}
								onChange={(event) => setBinaryPath(event.target.value)}
								placeholder={t("cfgBinaryPlaceholder")}
								spellCheck={false}
								value={binaryPath}
							/>
							<span className={styles.fieldHelper}>{t("cfgBinaryHelper")}</span>
						</div>
					</div>
				) : proxyUrl ? (
					<div className={styles.rowCard}>
						<RowList>
							<ValueRow label={t("cfgProxyUrl")} value={proxyUrl} />
						</RowList>
					</div>
				) : null}
			</section>

			{hasDiagnostics ? (
				<section className={styles.section}>
					<button
						aria-expanded={diagOpen}
						className={styles.disclosureBtn}
						onClick={() => setDiagOpen((open) => !open)}
						type="button"
					>
						<span
							aria-hidden="true"
							className={`${styles.disclosureChevron} ${diagOpen ? styles.disclosureChevronOpen : ""}`}
						>
							<ChevronRightIcon />
						</span>
						<span>{t("cfgSectionDiagnostics")}</span>
					</button>

					{diagOpen ? (
						<div className={styles.card}>
							{active.resolvedBinary ? (
								<div className={styles.diagRow}>
									<div className={styles.diagHeader}>
										<span className={styles.diagLabel}>{t("cfgBinaryDetected")}</span>
										<CopyPathButton label={t("cfgBinaryDetected")} value={active.resolvedBinary} />
									</div>
									<code className={styles.diagPath}>{active.resolvedBinary}</code>
								</div>
							) : null}
							{active.profileMode === "isolated" && active.profileDir ? (
								<div className={styles.diagRow}>
									<div className={styles.diagHeader}>
										<span className={styles.diagLabel}>{t("cfgProfileDir")}</span>
										<CopyPathButton label={t("cfgProfileDir")} value={active.profileDir} />
									</div>
									<code className={styles.diagPath}>{active.profileDir}</code>
								</div>
							) : null}
						</div>
					) : null}
				</section>
			) : null}

			<div className={styles.footnote}>{t("cfgToSNote")}</div>

			<ErrorLine text={action.error} />

			{manage && (hasUnsavedChanges || saved) ? (
				<div className={styles.footerBar}>
					<div className={`${styles.footerState} ${!hasUnsavedChanges && saved ? styles.footerStateSaved : ""}`}>
						{hasUnsavedChanges ? (
							<>
								<span aria-hidden="true" className={styles.footerStateDot} />
								<span>{t("cfgUnsavedChanges")}</span>
							</>
						) : (
							<>
								<CheckIcon />
								<span>{t("settingsSaved")}</span>
							</>
						)}
					</div>
					{hasUnsavedChanges ? (
						<div className={styles.footerActions}>
							<button className={styles.ghostBtn} disabled={action.pending} onClick={resetDraft} type="button">
								{t("cfgResetButton")}
							</button>
							<Button disabled={action.pending} onClick={() => void saveSettings(true)}>
								{t("cfgSaveAndTest")}
							</Button>
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}
