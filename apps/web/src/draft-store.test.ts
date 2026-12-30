import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createWebDraftStore, DRAFT_DB } from "./draft-store";

const account = { server: "cloud", where: "eu", id: "acc-1" };
const other = { server: "cloud", where: "eu", id: "acc-2" };
const draft = { key: '["cloud","eu","acc-1","u","w","room"]', value: "quarterly plan" };

beforeAll(() => vi.stubGlobal("IDBKeyRange", IDBKeyRange));

/** Every stored record, as someone reading the database would see it. */
async function rows(factory: IDBFactory): Promise<string> {
  const db = await new Promise<IDBDatabase>((resolve) => {
    const r = factory.open(DRAFT_DB);
    r.onsuccess = () => resolve(r.result);
  });
  const all = await new Promise<Array<{ account: string; draft: string; data: ArrayBuffer }>>((resolve) => {
    const r = db.transaction("drafts").objectStore("drafts").getAll();
    r.onsuccess = () => resolve(r.result);
  });
  db.close();
  return all.map((row) => `${row.account} ${row.draft} ${new TextDecoder().decode(row.data)}`).join("\n");
}

describe("the web draft store", () => {
  it("keeps drafts across pages, with no words or ids readable", async () => {
    const factory = new IDBFactory();
    const first = createWebDraftStore(factory);
    expect(await first.load(account)).toEqual([]);
    await first.apply(account, [draft], []);
    const stored = await rows(factory);
    expect(stored).not.toContain("quarterly");
    expect(stored).not.toContain("acc-1");

    const next = createWebDraftStore(factory);
    expect(await next.load(account)).toEqual([draft]);
    expect(await next.load(other)).toEqual([]);
    await next.apply(account, [], [draft.key]);
    expect(await next.load(account)).toEqual([]);
  });

  it("purges one account, and a tab that loaded before cannot write it back", async () => {
    const factory = new IDBFactory();
    const stale = createWebDraftStore(factory);
    const leaving = createWebDraftStore(factory);
    for (const who of [account, other]) {
      await stale.load(who);
      await stale.apply(who, [draft], []);
    }
    await leaving.purge(account);
    await expect(stale.apply(account, [draft], [])).rejects.toThrow();
    expect(await leaving.load(account)).toEqual([]);
    expect(await leaving.load(other)).toEqual([draft]);
    // Signed in again, the account saves as before.
    await leaving.apply(account, [draft], []);
    expect(await leaving.load(account)).toEqual([draft]);
  });

  it("deletes a draft past its age, though its account never comes back", async () => {
    const factory = new IDBFactory();
    const first = createWebDraftStore(factory);
    await first.load(account);
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    await first.apply(account, [draft], []);
    now.mockReturnValue(1_000 + 31 * 24 * 60 * 60 * 1000);
    await createWebDraftStore(factory).load(other);
    expect(await rows(factory)).toBe("");
    now.mockRestore();
  });
});
