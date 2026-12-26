import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { isSecretFile } = require("./secret-files.js");
const { isSecretPath } = require("./wip-commit.js");

const SECRETS = [
  ".env", ".env.local", ".env.production", "prod.env", "secrets.env", "devops-api.env", ".envrc", ".dev.vars",
  "secrets.yaml", "secrets.yml", "config/secrets.json", "app-secrets.toml", "secrets",
  "client_secret_123-abc.apps.googleusercontent.com.json", "client_secret.json",
  "service-account.json", "service_account_prod.json", "my-project-service-account.json",
  "credentials", "credentials.json", "db.credentials", "token.txt", "token.json", "gh.token",
  "server.pem", "a.key", "c.p12", "c.pfx", "r.keystore", "r.jks", "id_rsa", "id_ed25519_work",
  ".npmrc", ".netrc", "_netrc", ".pypirc", ".htpasswd", ".git-credentials", "kubeconfig",
  "prod.tfvars", "x.tfvars.json", "terraform.tfstate.backup", ".secrets/portal", "repo/.git/config",
  "Prod.ENV", "nested\\dir\\secrets.yaml",
];
const HARMLESS = [
  ".env.example", ".env.sample", ".env.template", "apps/web/.env.local.example", "prod.env.example",
  "src/env.js", "environment.ts", "src/secret-inventory.js", "docs/secrets.md", "src/credentials.ts",
  "docs/tokenizer.md", "keys.js", "package.json", "service-account.md", "config/git.json",
];

describe("secret-files — one list of secret-shaped file names", () => {
  test.each(SECRETS)("%s is secret", (p) => {
    expect(isSecretFile(p)).toBe(true);
    expect(isSecretPath(p)).toBe(true);
  });
  test.each(HARMLESS)("%s is readable", (p) => expect(isSecretFile(p)).toBe(false));
  test.each([".env.example", ".env.sample", ".env.template"])("%s may be committed", (p) => expect(isSecretPath(p)).toBe(false));
  test("the commit filter stays wider than the read filter", () => {
    for (const p of ["db.sql", "old.bak", "src/token-store.js", "secretsantaList.txt"]) expect(isSecretPath(p)).toBe(true);
  });
});
