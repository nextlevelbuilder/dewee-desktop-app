import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import workflow from "../../../.github/workflows/release.yml?raw";

/** The text of one top-level job (`  name:` up to the next job), or "" when it is missing. */
function job(name: string): string {
  const lines = workflow.split(/\r?\n/);
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0) return "";
  const end = lines.findIndex((line, i) => i > start && /^ {2}[a-z][a-z0-9-]*:$/.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

/** The steps of a job, each as its text from `- ` to the next step. */
function steps(text: string): string[] {
  return text.split(/\r?\n(?= {6}- )/).slice(1);
}

describe("web release workflow", () => {
  it("deploys chat.dewee.sh only after the stable release is published, from main, with the published bundle", () => {
    const production = job("web-production");
    expect(production).toMatch(/needs: \[version, publish\]/);
    expect(production).toMatch(
      /if: needs\.version\.outputs\.channel == 'stable' && github\.ref == 'refs\/heads\/main' && needs\.publish\.result == 'success'/,
    );
    expect(production).toContain('gh release download "$TAG"');
    expect(production).toContain("wrangler deploy --env production");
    // Nothing else deploys production, in particular not the job that runs before publishing.
    expect(workflow.match(/wrangler deploy --env production/g)).toHaveLength(1);
    expect(job("web")).not.toContain("--env production");
  });

  it("serves staging a build without demo data, built after the demo bundle is attached", () => {
    const web = steps(job("web"));
    const deploy = web.findIndex((s) => s.includes("wrangler deploy --env staging"));
    expect(deploy).toBeGreaterThan(0);
    const before = web.slice(0, deploy);
    const lastBuild = before.findLast((s) => s.includes("pnpm --filter @dewee/web build"));
    expect(lastBuild).toContain('VITE_DEWEE_DEMO: ""');
    expect(lastBuild).toContain("needs.version.outputs.channel == 'beta'");
    // The attached release bundle is uploaded before staging's rebuild replaces dist.
    const attach = web.findIndex((s) => s.includes("gh release upload"));
    expect(attach).toBeLessThan(web.indexOf(lastBuild ?? ""));
  });
});

describe("desktop release workflow", () => {
  const desktop = () => steps(job("desktop"));
  const BETA = "needs.version.outputs.channel == 'beta'";

  it("builds beta as its own app signed in to staging, and stable as before", () => {
    const build = desktop().find((s) => s.includes("tauri-apps/tauri-action"));
    expect(build).toBeDefined();
    // Real sign-in in every desktop build: no demo data.
    expect(build).not.toContain("VITE_DEWEE_DEMO");
    // One value, from repository configuration, only for beta; empty (production) otherwise.
    expect(build).toContain(`VITE_DEWEE_CLOUD_ISSUER: \${{ ${BETA} && vars.DEWEE_STAGING_ISSUER || '' }}`);
    // The beta identity only for the beta identity (dev betas), and nowhere else.
    expect(build).toContain(
      "${{ needs.version.outputs.identity == 'beta' && format('--config {0}/apps/desktop/src-tauri/tauri.beta.conf.json', github.workspace) || '' }}",
    );
    expect(workflow).toContain("[ \"$CHANNEL\" = beta ] && IDENTITY=beta");
    expect(workflow.match(/--config [^ ]*tauri\.beta\.conf\.json/g)).toHaveLength(1);
  });

  it("signs Windows with SSL.com only on public-beta and stable", () => {
    const build = desktop().find((s) => s.includes("tauri-apps/tauri-action")) ?? "";
    expect(build).toContain(
      "${{ runner.os == 'Windows' && needs.version.outputs.channel != 'beta' && format('--config {0}/apps/desktop/src-tauri/tauri.windows-signing.conf.json', github.workspace) || '' }}",
    );
    expect(workflow.match(/tauri\.windows-signing\.conf\.json/g)).toHaveLength(1);
    const vars = desktop().find((s) => s.includes("name: Signing variables (Windows")) ?? "";
    expect(vars).toContain("if: runner.os == 'Windows' && needs.version.outputs.channel != 'beta'");
  });

  it("releases beta on push to dev and signed channels only by dispatch from main", () => {
    expect(workflow).toMatch(/push:\n {4}branches: \[dev\]\n/);
    expect(workflow).toContain("main:public-beta) CHANNEL=public-beta; SUFFIX=rc ;;");
    expect(workflow).toContain("main:stable) CHANNEL=stable; SUFFIX=\"\" ;;");
    expect(job("full-suite")).toContain("needs.version.outputs.channel != 'beta'");
  });

  it("stops a beta release that has no staging issuer before building", () => {
    const all = desktop();
    const guard = all.findIndex((s) => s.includes("DEWEE_STAGING_ISSUER") && s.includes("exit 1"));
    const build = all.findIndex((s) => s.includes("tauri-apps/tauri-action"));
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(build);
    expect(all[guard]).toContain(`if: ${BETA}`);
    expect(all[guard]).toContain('if [ -z "$STAGING_ISSUER" ]');
    // A failing guard fails the release: bash runs it on every runner, and nothing lets it pass.
    expect(all[guard]).toContain("shell: bash");
    expect(all[guard]).not.toContain("continue-on-error");
  });

  it("lets a beta release build only with a staging issuer in the form the app compiles", () => {
    const guard = desktop().find((s) => s.includes("name: Staging target")) ?? "";
    const script = guard.split(/\n {8}run: \|\n/)[1]?.replace(/^ {10}/gm, "");
    expect(script).toBeTruthy();
    const passes = (issuer: string) =>
      spawnSync("bash", ["-c", script ?? ""], { env: { ...process.env, STAGING_ISSUER: issuer } }).status === 0;
    expect(passes("https://staging.example")).toBe(true);
    expect(passes("https://app-1.staging.example")).toBe(true);
    for (const bad of [
      "",
      "https://app.dewee.sh",
      "http://staging.example",
      "https://staging.example/",
      "https://Staging.example",
      "https://staging.example:8443",
      "https://staging.example/path",
      "https://staging..example",
      "https://staging.example.",
      " https://staging.example",
    ]) {
      expect(passes(bad), bad).toBe(false);
    }
  });
});
