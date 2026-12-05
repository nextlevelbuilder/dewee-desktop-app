// Where the macOS density test (wkwebview.mjs) may run, and what it does with this Mac's
// settings and Dewee's data there.
//
//   - "own-machine" (DEWEE_E2E_OWN_MACHINE=1): the settings are saved and Dewee's data moved
//     aside, and both are put back afterwards. This wins over CI and GITHUB_ACTIONS, so a shell
//     that happens to set CI never loses its data.
//   - "runner" (a GitHub Actions runner, GITHUB_ACTIONS=true): a throwaway machine, so the data
//     is deleted and nothing is put back.
//   - null: anywhere else; the test refuses to start.

/** @param {Record<string, string | undefined>} env @returns {"own-machine" | "runner" | null} */
export function runMode(env) {
  if (env.DEWEE_E2E_OWN_MACHINE === "1") return "own-machine";
  if (env.GITHUB_ACTIONS === "true") return "runner";
  return null;
}
