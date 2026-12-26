/**
 * @module secret-files
 * @version 0.1.0
 * @description The one list of secret-shaped file names. claude-api-agent
 *   never lists, reads or searches them (nothing of them may reach a request
 *   body); wip-commit / handoff never snapshot or push them (with a wider net
 *   on top: a file left out of a commit costs less than a leaked one). Names
 *   only — no file is opened here.
 */

'use strict';

// Committed on purpose: they carry key names, not values.
const ENV_EXAMPLE = /\.env(\.[\w-]+)*\.(example|sample|template)$/i;

const DATA = '(env|ya?ml|json|toml|ini|properties|txt|xml|conf|cfg|csv)';

const NAMES = [
  // dotenv: .env, .env.local, prod.env, secrets.env, .envrc, .dev.vars
  /^\.env(\..*)?$/, /\.env$/, /^\.envrc$/, /^\.dev\.vars$/,
  // keys and certificates
  /\.(pem|key|p12|pfx|ppk|keystore|jks)$/, /^id_(rsa|dsa|ecdsa|ed25519)/,
  // tool logins
  /^(\.npmrc|\.netrc|_netrc|\.pypirc|\.htpasswd|\.git-credentials)$/, /^kubeconfig/,
  // infrastructure state
  /\.tfvars(\.json)?$/, /\.tfstate/,
  // credentials, OAuth clients, service accounts, tokens
  new RegExp(`^[\\w.-]*credentials(\\.${DATA})?$`), /\.credentials$/,
  /^client[-_]secret.*\.json$/, /service[-_]account[\w.-]*\.json$/,
  /^token\.(txt|json)$/, /\.token$/,
];

// secrets.yaml, app-secrets.json — data files only: secrets.md and secrets.ts stay readable.
const SECRET_DATA = new RegExp(`secrets?([._-][^/]*)?\\.${DATA}$|^secrets?$`);

/** @param {string} relPath file name or relative path, either slash */
function isSecretFile(relPath) {
  const p = String(relPath).replace(/\\/g, '/').toLowerCase();
  const segments = p.split('/');
  const name = segments[segments.length - 1];
  if (segments.includes('.secrets')) return true;
  if (/(^|\/)\.git\/config$/.test(p)) return true; // remote URLs can carry a token
  if (ENV_EXAMPLE.test(name)) return false;
  if (NAMES.some((re) => re.test(name))) return true;
  return SECRET_DATA.test(name) && !/(^|\/)\.github\/workflows\//.test(p);
}

module.exports = { isSecretFile, ENV_EXAMPLE };
