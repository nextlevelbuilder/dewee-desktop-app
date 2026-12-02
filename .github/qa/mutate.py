import sys

# Apply one reviewer mutant to auth/peer.rs; exit 2 when the text to replace is not found.
PATH = "src/auth/peer.rs"
MUTANTS = {
    "control": [],
    "batch-reversed": [(
        "for ((asked, _, _), owner) in batch.into_iter().zip(found) {",
        "for ((asked, _, _), owner) in batch.into_iter().zip(found.into_iter().rev()) {",
    )],
    "untrusted-not-sticky": [(
        "(Rows::None, Some(uid)) => Rows::Owner(uid),",
        "(Rows::None | Rows::Untrusted, Some(uid)) => Rows::Owner(uid),",
    )],
    "unreadable-uid-skipped": [(
        "                    _ => Rows::Untrusted,\n",
        "                    (seen, None) => seen,\n                    _ => Rows::Untrusted,\n",
    )],
    "notify-one": [(
        "self.ended.notify_all();",
        "self.ended.notify_one();",
    )],
    "stale-batch-after-read": [(
        "            let read = (self.open)()\n"
        "                .and_then(|table| owners(BufReader::with_capacity(CHUNK, table), &wanted));\n"
        "            let mut turns = self.turns();\n",
        "            drop(wanted);\n"
        "            let mut text = Vec::new();\n"
        "            let raw = (self.open)().and_then(|mut table| table.read_to_end(&mut text));\n"
        "            let mut turns = self.turns();\n"
        "            let mut batch = batch;\n"
        "            batch.extend(std::mem::take(&mut turns.waiting));\n"
        "            let wanted: Vec<(&str, &str)> = batch.iter().map(|(_, p, r)| (p.as_str(), r.as_str())).collect();\n"
        "            let read = raw.and_then(|_| owners(&text[..], &wanted));\n"
        "            drop(wanted);\n",
    )],
}

name = sys.argv[1]
with open(PATH, encoding="utf-8") as f:
    text = f.read()
for old, new in MUTANTS[name]:
    if text.count(old) != 1:
        print(f"mutant {name}: expected one match, found {text.count(old)}")
        sys.exit(2)
    text = text.replace(old, new)
with open(PATH, "w", encoding="utf-8") as f:
    f.write(text)
print(f"mutant {name}: applied")
