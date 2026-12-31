import { createHash, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ALLOWED_URL_PREFIX =
  "https://github.com/Utkarshchaudhary009/my-browser/releases/download/";

export function buildCanonicalPayload({
  version,
  url,
  sha256,
  minHelperVersion = "1",
}) {
  return [
    `version=${version}`,
    `url=${url}`,
    `sha256=${sha256}`,
    `minHelperVersion=${minHelperVersion}`,
  ].join("\n");
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith("--")) {
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      args[key.slice(2)] = true;
    } else {
      args[key.slice(2)] = next;
      i += 1;
    }
  }
  return args;
}

function run() {
  const args = parseArgs(process.argv.slice(2));
  const version = String(args.version || "").trim().replace(/^v/, "");
  const zipPath = args.zip ? resolve(String(args.zip)) : "";
  const url = String(args.url || "").trim();
  const outPath = args.out ? resolve(String(args.out)) : "";
  const notes = String(args.notes || "").trim().slice(0, 140);
  const minHelperVersion = String(args["min-helper"] || "1").trim();

  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Invalid version: ${version}`);
  }
  if (!zipPath || !outPath) {
    throw new Error("Required: --version, --zip, --url, --out");
  }
  if (!url.startsWith(ALLOWED_URL_PREFIX) && !args["allow-any-url"]) {
    throw new Error(`Release URL must start with ${ALLOWED_URL_PREFIX}`);
  }

  const zipBytes = readFileSync(zipPath);
  const sha256 = createHash("sha256").update(zipBytes).digest("hex");
  const payload = buildCanonicalPayload({
    version,
    url,
    sha256,
    minHelperVersion,
  });

  const manifest = {
    version,
    url,
    sha256,
    notes,
    minHelperVersion,
    publishedAt: new Date().toISOString(),
  };

  const privateKeyPem = String(process.env.UPDATE_SIGNING_KEY || "").trim();
  if (privateKeyPem) {
    const signature = sign(
      "sha256",
      Buffer.from(payload, "utf8"),
      privateKeyPem,
    );
    manifest.sig = signature.toString("base64");
  } else if (args["require-signature"]) {
    throw new Error("UPDATE_SIGNING_KEY environment variable is required");
  }

  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  process.stdout.write(
    `Wrote ${outPath} (version=${version}, signed=${Boolean(manifest.sig)}, sha256=${sha256.slice(0, 12)}...)\n`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  run();
}
