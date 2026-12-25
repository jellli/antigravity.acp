// Web facet for `antigravity.acp`:
// - Unified global Antigravity settings (`AntigravityConfigKind` in Pi Settings)
// - Native composer footer control (permission mode picker + Settings shortcut)
// - Native transcript step cards (with colored diffs) and permission approval forms

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { requestForm, SmartToyIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { composerPart, toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { AntigravityGlobalSettings, CONFIG_READ, ConfigStatusLine } from "./config-settings.tsx";
import { AntigravityConfigKind, AntigravityPermissionRequest, STEP_TOOL_NAME } from "./contract.ts";
import { messages } from "./messages.ts";
import { antigravityAcpPlugin } from "./plugin.ts";
import { AntigravityPermissionForm, antigravityStepCard, NativeChatModePicker } from "./provider/native-ui.tsx";

export default defineFacet((_host, self) => {
	thingPage(self, AntigravityConfigKind, {
		title: messages.message("configKindTitle"),
		icon: SmartToyIcon,
		views: [],
		configuration: true,
		status: { component: ConfigStatusLine, read: CONFIG_READ },
		settings: { component: AntigravityGlobalSettings, read: CONFIG_READ },
	});

	composerPart(self, { slot: "footer", part: antigravityAcpPlugin.id("mode"), component: NativeChatModePicker });
	toolCard(self, STEP_TOOL_NAME, antigravityStepCard);
	requestForm(self, AntigravityPermissionRequest, AntigravityPermissionForm);

	self.contribute(Translations, messages.translations);
});
