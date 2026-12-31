import { generateKeyPairSync } from "node:crypto";

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});

const publicDerB64 = publicKey
  .export({ type: "spki", format: "der" })
  .toString("base64");
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });

process.stdout.write(
  [
    "=== 1) Pin this PUBLIC key in updater/my_browser_updater.py and updater/my-browser-updater.ps1 ===",
    `updater/my_browser_updater.py:   PINNED_UPDATE_PUBLIC_KEY_B64 = "${publicDerB64}"`,
    `updater/my-browser-updater.ps1:  $PinnedPublicKeyB64 = "${publicDerB64}"`,
    "",
    "=== 2) Save this PRIVATE key as GitHub Actions secret UPDATE_SIGNING_KEY (never commit it) ===",
    privatePem.trimEnd(),
    "",
  ].join("\n"),
);
