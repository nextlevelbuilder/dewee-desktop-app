#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const errors = [];

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out.sort();
}

const allFiles = walk(root);
const mdFiles = allFiles.filter((f) => f.endsWith(".md"));
const jsonFiles = allFiles.filter((f) => f.endsWith(".json"));

// 1. Relative Markdown links check
for (const file of mdFiles) {
  const rel = path.relative(root, file);
  const content = fs.readFileSync(file, "utf8");
  for (const match of content.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)) {
    const rawTarget = match[2].trim().split("#")[0];
    if (!rawTarget || /^(https?:|mailto:|#)/.test(rawTarget)) continue;
    const resolved = path.resolve(path.dirname(file), rawTarget);
    if (!fs.existsSync(resolved)) {
      errors.push(`Broken relative link in ${rel}: (${match[2]})`);
    }
  }
}

// 2. JSON syntax check
for (const file of jsonFiles) {
  const rel = path.relative(root, file);
  try {
    JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    errors.push(`Invalid JSON in ${rel}: ${err.message}`);
  }
}

// 3. Validate declarative example manifest & view template against contract rules
const CONTAINER_TYPES = new Set(["stack", "row", "section", "list"]);
const LEAF_TYPES = new Set(["heading", "text", "badge", "key_value", "action_button", "empty_state"]);

const manifestPath = path.join(root, "examples/extensions/crm/manifest.json");
if (fs.existsSync(manifestPath)) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const schema = JSON.parse(
    fs.readFileSync(path.join(root, "contracts/extension-manifest.schema.json"), "utf8"),
  );
  for (const req of schema.required) {
    if (!(req in manifest)) {
      errors.push(`CRM manifest missing required key: ${req}`);
    }
  }
  const allowedKeys = new Set(Object.keys(schema.properties));
  for (const key of Object.keys(manifest)) {
    if (!allowedKeys.has(key)) {
      errors.push(`CRM manifest has disallowed key: ${key}`);
    }
  }
  const allowedPoints = new Set(schema.properties.contributes.items.properties.point.enum);
  for (const contrib of manifest.contributes || []) {
    if (!allowedPoints.has(contrib.point)) {
      errors.push(`CRM manifest invalid contribution point: ${contrib.point}`);
    }
    if (contrib.template) {
      const tplPath = path.join(path.dirname(manifestPath), contrib.template);
      if (!fs.existsSync(tplPath)) {
        errors.push(`CRM manifest references missing template: ${contrib.template}`);
      } else {
        const view = JSON.parse(fs.readFileSync(tplPath, "utf8"));
        validateViewNode(view, 1, contrib.template);
      }
    }
  }
  if (manifest.digests) {
    for (const [assetRel, expected] of Object.entries(manifest.digests)) {
      if (!/^sha256:[0-9a-f]{64}$/.test(expected)) {
        errors.push(`CRM manifest invalid digest format for ${assetRel}: ${expected}`);
        continue;
      }
      const assetPath = path.join(path.dirname(manifestPath), assetRel);
      if (!fs.existsSync(assetPath)) {
        errors.push(`CRM manifest digest references missing asset: ${assetRel}`);
        continue;
      }
      const actual =
        "sha256:" + crypto.createHash("sha256").update(fs.readFileSync(assetPath)).digest("hex");
      if (actual !== expected) {
        errors.push(`CRM manifest digest mismatch for ${assetRel}: expected ${expected}, got ${actual}`);
      }
    }
  }
}

function validateViewNode(node, depth, label) {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    errors.push(`Invalid view node in ${label} at depth ${depth}`);
    return;
  }
  if (depth > 4) {
    errors.push(`View node exceeds max nesting depth (4) in ${label}`);
    return;
  }
  if (CONTAINER_TYPES.has(node.type)) {
    if (!Array.isArray(node.children)) {
      errors.push(`Container node "${node.type}" missing children array in ${label}`);
      return;
    }
    if (node.children.length > 50) {
      errors.push(`Container node "${node.type}" exceeds maxItems (50) in ${label}`);
    }
    for (const child of node.children) {
      validateViewNode(child, depth + 1, label);
    }
  } else if (!LEAF_TYPES.has(node.type)) {
    errors.push(`Disallowed view node type "${node.type}" in ${label}`);
  }
}

// 4. Guard against publishing raw upstream security finding IDs in public docs
const SECURITY_FINDING_ID_PATTERN = /(media\/isolation|security)\s+findings?\s+#\d+/i;
for (const file of mdFiles) {
  const rel = path.relative(root, file);
  const content = fs.readFileSync(file, "utf8");
  if (SECURITY_FINDING_ID_PATTERN.test(content)) {
    errors.push(`Potential raw security finding ID reference in public doc: ${rel}`);
  }
}

if (errors.length > 0) {
  console.error("Docs/contracts check failed:");
  for (const err of errors) console.error(`- ${err}`);
  process.exit(1);
}

console.log(
  `Docs/contracts check passed (${mdFiles.length} markdown files, ${jsonFiles.length} json files).`,
);
