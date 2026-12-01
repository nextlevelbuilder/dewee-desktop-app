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
