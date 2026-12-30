import { ComputerUseSection } from "../../features/computer-use/host-controls";
import { ComputerPolicySection } from "../../features/computer-use/policy-section";
import { BUILD_VERSION } from "../../features/start/build-info";
import { PageHeader } from "../../features/start/page-header";
import { useT } from "../../runtime";
import { SessionsSection, SignOutSection, UpdateSection } from "./account-sections";
import { AppearanceSection } from "./appearance-section";
import { DeviceSection } from "./device-section";
import { settingsMessages } from "./messages";
import { ServerTrustSection } from "./server-trust-section";
import { SettingsSideNav, SettingsTabs } from "./settings-nav";

/** Settings · account and appearance (design board 29). */
export default function SettingsScreen({ version = BUILD_VERSION }: { version?: string | null }) {
  const t = useT(settingsMessages);
  const shownVersion = version ?? t("devBuild");
  return (
    <>
      <SettingsSideNav />
      <main className="main">
        <div className="st-settings-main">
          <SettingsTabs />
          <PageHeader eyebrow={t("eyebrow")} title={t("title")} emphasis={t("titleEm")} />
          <AppearanceSection />
          <DeviceSection />
          <ComputerUseSection />
          <ComputerPolicySection />
          <SessionsSection version={shownVersion} />
          <ServerTrustSection />
          <UpdateSection version={shownVersion} />
          <SignOutSection />
        </div>
      </main>
    </>
  );
}
