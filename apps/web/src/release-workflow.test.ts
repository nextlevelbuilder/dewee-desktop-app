import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ciWorkflow from "../../../.github/workflows/ci.yml?raw";
import workflow from "../../../.github/workflows/release.yml?raw";

/** The text of one top-level job (`  name:` up to the next job), or "" when it is missing. */
function job(name: string, text = workflow): string {
  const lines = text.split(/\r?\n/);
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

const TEST_CATALOG_FLAG = "VITE_DEWEE_TEST_CATALOG";
const TEST_CATALOG_CHECK = "node .github/scripts/check-no-test-catalog.mjs";

/** The top-level job names of a workflow. */
function jobNames(text: string): string[] {
  return [...text.matchAll(/^ {2}([a-z][a-z0-9-]*):\s*$/gm)].map((m) => m[1]!);
}

/** A step's lines without comments, so a comment never counts as a command or a setting. */
function code(step: string): string {
  return step
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

/** The `NAME: value` entries of a step's own `env:` block (not `with:` or any other block). */
function stepEnv(step: string): Map<string, string> {
  const lines = code(step).split("\n");
  const start = lines.findIndex((line) => /^ {8}env:\s*$/.test(line));
  const env = new Map<string, string>();
  if (start < 0) return env;
  for (const line of lines.slice(start + 1)) {
    const entry = /^ {10}([A-Za-z_][A-Za-z0-9_]*):(.*)$/.exec(line);
    if (!entry) break;
    env.set(entry[1]!, entry[2]!.trim());
  }
  return env;
}

/** Whether a step builds a frontend: a package-manager build, a Vite or Tauri build, or the Tauri action. */
function buildsFrontend(step: string): boolean {
  const text = code(step);
  return (
    /uses:\s*tauri-apps\/tauri-action@/.test(text) ||
    /\b(?:pnpm|npm|npx|yarn)\b[^\n]*\bbuild\b/.test(text) ||
    /\b(?:vite|tauri)\s+build\b/.test(text)
  );
}

/**
 * Where a release workflow could ship the test catalog: a mention of the flag other than an
 * explicit empty value; a frontend build whose own `env:` block does not set the release
 * version; a frontend build not followed at once by the build-output check.
 */
function testCatalogReleaseViolations(text: string): string[] {
  const violations: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.includes(TEST_CATALOG_FLAG) && !new RegExp(`^\\s*${TEST_CATALOG_FLAG}:\\s*(""|'')\\s*(#.*)?$`).test(line)) {
      violations.push(`sets ${TEST_CATALOG_FLAG}: ${line.trim()}`);
    }
  }
  let builds = 0;
  for (const name of jobNames(text)) {
    const all = steps(job(name, text));
    all.forEach((step, i) => {
      if (!buildsFrontend(step)) return;
      builds++;
      const title = `${name}: ${step.split(/\r?\n/)[0]!.trim()}`;
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a template
      if (stepEnv(step).get("VITE_APP_VERSION") !== "${{ needs.version.outputs.version }}")
        violations.push(`${title} does not set VITE_APP_VERSION`);
      if (!code(all[i + 1] ?? "").includes(TEST_CATALOG_CHECK)) violations.push(`${title} is not followed by the test catalog check`);
    });
  }
  if (builds === 0) violations.push("no frontend build step found");
  return violations;
}

describe("test catalog in release builds", () => {
  it("no beta or stable build configuration enables the test catalog, and every build is checked", () => {
    expect(testCatalogReleaseViolations(workflow)).toEqual([]);
  });

  it("checks the web build in CI after building it, and runs the guard on every PR", () => {
    const js = steps(job("js", ciWorkflow));
    const build = js.findIndex((step) => /pnpm --filter @dewee\/web build/.test(code(step)));
    expect(build).toBeGreaterThan(0);
    expect(code(js[build + 1] ?? "")).toContain(`${TEST_CATALOG_CHECK} apps/web/dist`);
    const guard = js.find((step) => code(step).includes("test-catalog-guard.test.ts"));
    expect(guard).toBeDefined();
    expect(guard).not.toMatch(/^\s+if:/m);
  });

  const release = (env: string[], next = `      - name: Check\n        run: ${TEST_CATALOG_CHECK} apps/web/dist`) =>
    ["jobs:", "  web:", "    steps:", "      - name: Build", ...env, "        run: pnpm --filter=@dewee/web build", next].join("\n");
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a template
  const version = "          VITE_APP_VERSION: ${{ needs.version.outputs.version }}";

  it("accepts a checked build that sets the version, with or without an explicit empty flag", () => {
    expect(testCatalogReleaseViolations(release(["        env:", version]))).toEqual([]);
    expect(testCatalogReleaseViolations(release(["        env:", version, `          ${TEST_CATALOG_FLAG}: ""`]))).toEqual([]);
  });

  it("fails when a release build sets the flag, by value, expression or shell", () => {
    for (const line of [
      `          ${TEST_CATALOG_FLAG}: "1"`,
      `          ${TEST_CATALOG_FLAG}: 1`,
      `          ${TEST_CATALOG_FLAG}: \${{ needs.version.outputs.channel == 'beta' && '1' || '' }}`,
      `          run: echo "${TEST_CATALOG_FLAG}=1" >> "$GITHUB_ENV"`,
    ]) {
      expect([line, testCatalogReleaseViolations(release(["        env:", version, line])).length]).toEqual([line, 1]);
    }
  });

  it("fails when a build has no version in its env block, or is not checked next", () => {
    expect(testCatalogReleaseViolations(release([]))).toHaveLength(1);
    expect(testCatalogReleaseViolations(release(["        env:", '          VITE_APP_VERSION: ""']))).toHaveLength(1);
    expect(testCatalogReleaseViolations(release(["        with:", version]))).toHaveLength(1);
    expect(
      testCatalogReleaseViolations(release(["        env:", version], "      - name: Upload\n        run: gh release upload")),
    ).toHaveLength(1);
    const tauri = [
      "jobs:",
      "  desktop:",
      "    steps:",
      "      - name: Installers",
      "        uses: tauri-apps/tauri-action@0000000 # v0",
    ].join("\n");
    expect(testCatalogReleaseViolations(tauri)).toHaveLength(2);
    expect(testCatalogReleaseViolations("jobs:\n  none:\n    steps:\n      - run: echo")).toEqual(["no frontend build step found"]);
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
      `\${{ needs.version.outputs.identity == 'beta' && format('--config {0}/apps/desktop/src-tauri/tauri.beta.conf.json', github.workspace) || '' }}`,
    );
    expect(workflow).toContain('[ "$CHANNEL" = beta ] && IDENTITY=beta');
    expect(workflow.match(/--config [^ ]*tauri\.beta\.conf\.json/g)).toHaveLength(1);
  });

  it("signs Windows with SSL.com only on public-beta and stable", () => {
    const build = desktop().find((s) => s.includes("tauri-apps/tauri-action")) ?? "";
    expect(build).toContain(
      `\${{ runner.os == 'Windows' && needs.version.outputs.channel != 'beta' && format('--config {0}/apps/desktop/src-tauri/tauri.windows-signing.conf.json', github.workspace) || '' }}`,
    );
    expect(workflow.match(/tauri\.windows-signing\.conf\.json/g)).toHaveLength(1);
    const vars = desktop().find((s) => s.includes("name: Signing variables (Windows")) ?? "";
    expect(vars).toContain("if: runner.os == 'Windows' && needs.version.outputs.channel != 'beta'");
  });

  it("releases beta on push to dev and signed channels only by dispatch from main", () => {
    expect(workflow).toMatch(/push:\n {4}branches: \[dev\]\n/);
    expect(workflow).toContain("main:public-beta) CHANNEL=public-beta; SUFFIX=rc ;;");
    expect(workflow).toContain('main:stable) CHANNEL=stable; SUFFIX="" ;;');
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

describe("desktop updates", () => {
  const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
  const SCRIPT = join(ROOT, ".github/scripts/updater-manifest.mjs");
  const config = (name: string) =>
    JSON.parse(readFileSync(join(ROOT, "apps/desktop/src-tauri", name), "utf8")) as {
      bundle?: { createUpdaterArtifacts?: boolean };
      plugins?: { updater?: { pubkey?: string; endpoints?: string[] } };
    };
  const run = (args: string[], cwd?: string) => spawnSync("node", [SCRIPT, ...args], { cwd, encoding: "utf8" });

  it("stops every release before its tag when the updater key is missing", () => {
    const guard = steps(job("version")).find((s) => s.includes("name: Updater signing key is set")) ?? "";
    expect(guard).toContain("if: steps.v.outputs.release == 'true'");
    const draft = steps(job("version")).findIndex((s) => s.includes("name: macOS signing secrets are set"));
    expect(steps(job("version")).indexOf(guard)).toBeLessThan(draft);
    const script = guard.split(/\n {8}run: \|\n/)[1]?.replace(/^ {10}/gm, "");
    expect(script).toBeTruthy();
    const passes = (env: Record<string, string>) =>
      spawnSync("bash", ["-c", script ?? ""], {
        env: { PATH: process.env.PATH ?? "", TAURI_SIGNING_PRIVATE_KEY: "", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "", ...env },
      }).status === 0;
    expect(passes({ TAURI_SIGNING_PRIVATE_KEY: "k", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "p" })).toBe(true);
    expect(passes({ TAURI_SIGNING_PRIVATE_KEY: "k" })).toBe(false);
    expect(passes({ TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "p" })).toBe(false);
    expect(passes({})).toBe(false);
  });

  it("signs update archives and bakes in the build's own channel manifest", () => {
    const build = steps(job("desktop")).find((s) => s.includes("tauri-apps/tauri-action")) ?? "";
    expect(build).toContain(`TAURI_SIGNING_PRIVATE_KEY: \${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}`);
    expect(build).toContain(`TAURI_SIGNING_PRIVATE_KEY_PASSWORD: \${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}`);
    expect(build).toContain("includeUpdaterJson: false");
    expect(build).toContain(
      `--config \${{ github.workspace }}/apps/desktop/src-tauri/tauri.updater.\${{ needs.version.outputs.channel }}.conf.json`,
    );
  });

  it("gives each channel its own manifest, and local builds none", () => {
    const base = config("tauri.conf.json");
    expect(base.plugins?.updater?.pubkey).toMatch(/^[A-Za-z0-9+/=]{100,}$/);
    expect(base.plugins?.updater?.endpoints).toEqual([]);
    // A local `tauri build` has no signing key, so only release overlays create update archives.
    expect(base.bundle?.createUpdaterArtifacts).toBeUndefined();
    for (const channel of ["beta", "public-beta", "stable"]) {
      const overlay = config(`tauri.updater.${channel}.conf.json`);
      expect(overlay.bundle?.createUpdaterArtifacts).toBe(true);
      expect(overlay.plugins?.updater?.endpoints).toEqual([
        `https://github.com/nextlevelbuilder/dewee-desktop-app/releases/download/updater/latest-${channel}.json`,
      ]);
      expect(overlay.plugins?.updater?.pubkey).toBeUndefined();
    }
  });

  it("points the manifest at the release only once it is published", () => {
    const manifest = job("updater-manifest");
    expect(manifest).toContain("needs: [version, publish]");
    expect(manifest).toContain("needs.publish.result == 'success'");
    expect(manifest).toContain(`gh release upload updater "\${FILES[@]}" --clobber`);
    expect(manifest).toContain("--prerelease --latest=false");
    // A stable release moves public-beta installs on unless a newer rc is already there.
    expect(manifest).toContain('if [ "$CHANNEL" = stable ]; then');
    expect(manifest).toContain('cp "latest-$CHANNEL.json" latest-public-beta.json');
  });

  describe("manifest script", () => {
    const BASE = "https://github.com/nextlevelbuilder/dewee-desktop-app/releases/download/v1.2.0";
    const ASSETS = [
      "Dewee_universal.app.tar.gz",
      "Dewee_universal.app.tar.gz.sig",
      "Dewee_1.2.0_universal.dmg",
      "Dewee_1.2.0_x64-setup.exe",
      "Dewee_1.2.0_x64-setup.exe.sig",
      "Dewee_1.2.0_x64_en-US.msi",
      "Dewee_1.2.0_x64_en-US.msi.sig",
      "Dewee_1.2.0_amd64.AppImage",
      "Dewee_1.2.0_amd64.AppImage.sig",
      "Dewee_1.2.0_amd64.deb",
    ];
    function fixture(names: string[]) {
      const dir = mkdtempSync(join(tmpdir(), "updater-manifest-"));
      mkdirSync(join(dir, "sigs"));
      writeFileSync(join(dir, "assets.json"), JSON.stringify(names.map((name) => ({ name, url: `${BASE}/${name}` }))));
      for (const name of names.filter((n) => n.endsWith(".sig"))) writeFileSync(join(dir, "sigs", name), `sig of ${name}\n`);
      return dir;
    }
    const manifest = (dir: string) =>
      run(["manifest", "--assets", "assets.json", "--sigs", "sigs", "--version", "1.2.0", "--notes", "Dewee v1.2.0"], dir);

    it("covers both Mac architectures with the universal app, Windows with NSIS, Linux with the AppImage", () => {
      const result = manifest(fixture(ASSETS));
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      const json = JSON.parse(result.stdout);
      expect(json.version).toBe("1.2.0");
      expect(Object.keys(json.platforms).sort()).toEqual(["darwin-aarch64", "darwin-x86_64", "linux-x86_64", "windows-x86_64"]);
      expect(json.platforms["darwin-aarch64"]).toEqual(json.platforms["darwin-x86_64"]);
      expect(json.platforms["darwin-x86_64"]).toEqual({
        url: `${BASE}/Dewee_universal.app.tar.gz`,
        signature: "sig of Dewee_universal.app.tar.gz.sig",
      });
      expect(json.platforms["windows-x86_64"].url).toBe(`${BASE}/Dewee_1.2.0_x64-setup.exe`);
      expect(json.platforms["linux-x86_64"].url).toBe(`${BASE}/Dewee_1.2.0_amd64.AppImage`);
    });

    it("fails when a platform's installer or signature is missing", () => {
      for (const drop of ["Dewee_universal.app.tar.gz.sig", "Dewee_1.2.0_x64-setup.exe", "Dewee_1.2.0_amd64.AppImage.sig"]) {
        const result = manifest(fixture(ASSETS.filter((n) => n !== drop)));
        expect(result.status, drop).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("::error::The updater manifest needs");
      }
    });

    it("orders versions as semver, a release after its prereleases", () => {
      const newer = (a: string, b: string) => run(["newer", a, b]).status === 0;
      expect(newer("1.2.0", "1.2.0-rc.3")).toBe(true);
      expect(newer("1.2.0-rc.3", "1.2.0")).toBe(false);
      expect(newer("1.2.0-rc.10", "1.2.0-rc.9")).toBe(true);
      expect(newer("1.3.0-rc.1", "1.2.0")).toBe(true);
      expect(newer("1.2.0", "1.2.0")).toBe(false);
      expect(newer("1.10.0", "1.9.9")).toBe(true);
    });
  });
});
