import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detectWebHandoff,
  detectCardHandoff,
  replyHandoff,
  setupStepHandoff,
  unguidedCredentialItem,
  openItemGuideService,
  hasHandoffSentence,
  matchService,
  hasNumberedUiSteps,
  hasArrowChain,
  isExcludedUrl,
  containsCompletionCard,
  webGuideInvokedThisTurn,
  writePendingHandoff,
  consumePendingHandoff,
  buildPendingHint,
  IMPERATIVE_RE,
} from "./guide-handoff.js";

const CARD = "✨✨✨";

describe("detectWebHandoff — must trigger (real session examples)", () => {
  test("Upstash 5-Klicks heading + numbered steps", () => {
    const text = [
      "**Upstash anbinden — 5 Klicks, dann kannst du schlafen:**",
      "",
      "1. Auf upstash.com einloggen",
      "2. Neue Redis-Datenbank anlegen",
      "3. Connection-String kopieren",
    ].join("\n");
    expect(detectWebHandoff(text)).toEqual({ service: "Upstash" });
  });

  test("numbered heading step alone, service named earlier", () => {
    const text = ["Um Supabase Storage einzurichten:", "", "**1. Storage-Tab öffnen**"].join("\n");
    expect(detectWebHandoff(text)).toEqual({ service: "Supabase" });
  });

  test("numbered step with an external URL — service is the URL's host, not a placeholder", () => {
    const text =
      "3. Die unten erzeugte URL im Browser öffnen → deinen Server wählen → autorisieren.\n" +
      "(https://discord.com/oauth2/authorize?client_id=123)";
    expect(detectWebHandoff(text)).toEqual({ service: "discord.com" });
  });

  test("≥2 arrows + a named service (no numbered list)", () => {
    const text = "In Vercel: Project → Settings → Environment Variables, dort den Key setzen.";
    expect(detectWebHandoff(text)).toEqual({ service: "Vercel" });
  });

  test("English numbered steps", () => {
    const text = "Set up Stripe:\n1. Open the Stripe dashboard\n2. Click Developers\n3. Copy the secret key";
    expect(detectWebHandoff(text)).toEqual({ service: "Stripe" });
  });
});

describe("detectWebHandoff — StretchTimer wording (#519)", () => {
  test("Vercel Marketplace → Neon connect, arrow chain", () => {
    const text =
      "Neon musst du noch über den Vercel Marketplace verbinden: " +
      "Storage → Create Database → Neon → Connect.";
    expect(detectWebHandoff(text)).toEqual({ service: "Vercel" });
  });

  test("Vercel Marketplace → Neon connect, numbered German steps using 'erstellen' (no other UI verb)", () => {
    const text = [
      "Im Vercel Dashboard noch die Datenbank verbinden:",
      "1. Im Marketplace-Tab Neon-Postgres erstellen",
      "2. Projekt mit dem Konto verknüpfen",
    ].join("\n");
    expect(detectWebHandoff(text)).toEqual({ service: "Vercel" });
  });

  test("bare 'Neon' without database/postgres context does not name a service", () => {
    expect(matchService("Die neon-farbene Schrift wirkt zu grell.")).toBeNull();
  });

  test("cron-job.org job, prose shape (service + credential noun + creation verb)", () => {
    const text =
      "Zuletzt noch bei cron-job.org einen Cronjob anlegen, der die " +
      "Stretch-Reminder-URL alle 5 Minuten aufruft.";
    expect(detectWebHandoff(text)).toEqual({ service: "cron-job.org" });
  });

  test("cron-job.org job, English prose shape", () => {
    const text = "You still need to create a cron job on cron-job.org that pings the reminder URL every 5 minutes.";
    expect(detectWebHandoff(text)).toEqual({ service: "cron-job.org" });
  });

  test("cron-job.org named as a service even standalone", () => {
    expect(matchService("Öffne cron-job.org und leg den Job an.")).toEqual({ name: "cron-job.org", named: true });
  });
});

describe("detectWebHandoff — prose shape (#506, exact session wording)", () => {
  const PROSE =
    "Dein Teil fürs Aktivieren von R2 ist, einen Cloudflare-Account mit R2 anzulegen (braucht eine Karte). " +
    "Dazu einen Budget-Alert bei 1 $, einen Bucket `sc-companion-assets` in der EU-Region, nicht öffentlich, " +
    "und einen API-Token, der nur auf diesen Bucket zugreifen darf. " +
    "Die Schritte 1–3 dazu stehen in cloudflare/assets-worker/README.md.";

  test("one prose sentence naming service + credential noun + creation verb", () => {
    expect(detectWebHandoff(PROSE)).toEqual({ service: "Cloudflare" });
  });

  test("hasHandoffSentence isolates the qualifying sentence", () => {
    expect(hasHandoffSentence(PROSE)).toEqual({ service: "Cloudflare" });
  });

  test("English prose shape", () => {
    const text = "Your part is to create a Stripe account and generate an API key for the webhook.";
    expect(detectWebHandoff(text)).toEqual({ service: "Stripe" });
  });

  test("credential noun without a creation verb does not trigger", () => {
    expect(detectWebHandoff("Der Cloudflare-Account ist schon da, der Bucket auch.")).toBeNull();
  });

  test("creation verb without a credential noun does not trigger", () => {
    expect(detectWebHandoff("Bei Cloudflare musst du noch etwas einrichten, dazu später mehr.")).toBeNull();
  });

  test("self-performed (Claude did it) is excluded — German", () => {
    expect(detectWebHandoff("Ich habe den Cloudflare-Account mit R2 bereits angelegt.")).toBeNull();
  });

  test("self-performed (Claude did it) is excluded — English", () => {
    expect(detectWebHandoff("I already created the Cloudflare account and generated the API key.")).toBeNull();
  });
});

describe("detectCardHandoff — copy verbs (#617 follow-up)", () => {
  test("the issue's exact one-arrow wording triggers", () => {
    expect(detectCardHandoff({ userTest: ["CRON_SECRET aus Vercel kopieren → gh secret set CRON_SECRET"] }))
      .toEqual({ service: "Vercel" });
  });

  test("English copy of a credential from a dashboard triggers", () => {
    expect(detectCardHandoff({ userTest: ["Copy the API key from the Stripe dashboard into .env"] }))
      .toEqual({ service: "Stripe" });
  });

  test("a plain file copy (no service, no credential) does not trigger", () => {
    expect(detectCardHandoff({ userTest: ["Kopiere die Datei config.json nach dist/"] })).toBeNull();
  });

  test("a self-performed copy is excluded — German and English", () => {
    expect(detectCardHandoff({ userTest: ["Ich habe den API-Key aus Vercel kopiert."] })).toBeNull();
    expect(detectCardHandoff({ userTest: ["I copied the token from GitHub."] })).toBeNull();
  });
});

describe("detectCardHandoff — card payload (#506)", () => {
  test("userFinalTest item with the exact session wording", () => {
    const card = {
      userFinalTest: ["Cloudflare-Account mit R2 anlegen (Karte), Budget-Alert 1 $, Bucket, API-Token erstellen"],
    };
    expect(detectCardHandoff(card)).toEqual({ service: "Cloudflare" });
  });

  test("open item with the exact session wording (no service named) does not trigger alone", () => {
    const card = { open: ["Account steht → Secrets, Worker-Deploy, Umschalten + Kopie der 340 MB übernehme ich"] };
    expect(detectCardHandoff(card)).toBeNull();
  });

  test("a hit in open is found even when userFinalTest is clean", () => {
    const card = {
      userFinalTest: ["npm test grün"],
      open: ["Noch einen Supabase-Bucket für Assets anlegen"],
    };
    expect(detectCardHandoff(card)).toEqual({ service: "Supabase" });
  });

  test("{text, reply} and {action} object shapes are read", () => {
    expect(detectCardHandoff({ open: [{ text: "Vercel-API-Token erstellen", reply: "ja" }] }))
      .toEqual({ service: "Vercel" });
    expect(detectCardHandoff({ userFinalTest: [{ action: "Supabase-Secret anlegen" }] }))
      .toEqual({ service: "Supabase" });
  });

  test("self-performed wording in a card item is excluded", () => {
    expect(detectCardHandoff({ open: ["Ich habe den Supabase-Bucket bereits angelegt."] })).toBeNull();
  });

  test("empty / missing fields", () => {
    expect(detectCardHandoff({})).toBeNull();
    expect(detectCardHandoff({ userFinalTest: [], open: [] })).toBeNull();
  });
});

describe("detectCardHandoff — userTest and user-waiting validation (#617)", () => {
  test("a userTest item with a Vercel arrow chain", () => {
    const card = { userTest: ["Vercel → Settings → Environment Variables → CRON_SECRET kopieren, dann `gh secret set CRON_SECRET`"] };
    expect(detectCardHandoff(card)).toEqual({ service: "Vercel" });
  });

  test("a validation item waitsOn:user — its evidence is scanned", () => {
    const card = {
      validation: [
        { requirement: "Cron läuft nachts", status: "partial", waitsOn: "user",
          evidence: "Vercel-Dashboard → Settings → Environment Variables → CRON_SECRET kopieren" },
      ],
    };
    expect(detectCardHandoff(card)).toEqual({ service: "Vercel" });
  });

  test("a validation item waitsOn:user — its requirement is scanned", () => {
    const card = { validation: [{ requirement: "Supabase-Bucket für Assets anlegen", status: "unmet", waitsOn: "user" }] };
    expect(detectCardHandoff(card)).toEqual({ service: "Supabase" });
  });

  test("any other waitsOn (or none, or a string item) does not trigger", () => {
    const evidence = "Vercel-Dashboard → Settings → Environment Variables → CRON_SECRET kopieren";
    for (const waitsOn of ["deploy", "external", "pending", undefined]) {
      expect(detectCardHandoff({ validation: [{ requirement: "r", status: "partial", waitsOn, evidence }] })).toBeNull();
    }
    expect(detectCardHandoff({ validation: [evidence] })).toBeNull();
  });
});

describe("detectWebHandoff — must NOT trigger", () => {
  test("local CLI cleanup, no external service", () => {
    expect(detectWebHandoff("Worktree manuell aufräumen: `git worktree remove --force ./wt`")).toBeNull();
  });

  test("verification bullet inside the completion card is out of scope", () => {
    const text =
      "Alles erledigt.\n\n" +
      `### **${CARD} Deploy fertig ${CARD}**\n\n` +
      "1. Produktion (x.vercel.app) nach dem Deploy öffnen: Ankunft sichtbar\n\n---";
    expect(detectWebHandoff(text)).toBeNull();
  });

  test("comma-chained prose (no numbered list, no arrows) is not a hand-off", () => {
    const text =
      'Zeigt das „Needs authentication", dann in der Session `/mcp` öffnen, ' +
      '`supabase` wählen, „Authenticate" und den Browser-Login durchlaufen.';
    expect(detectWebHandoff(text)).toBeNull();
  });

  test("a card turn with a GitHub PR URL and arrows is not a hand-off", () => {
    const text =
      "PR https://github.com/Jerry0022/dotclaude/pull/472 → CI grün → gemergt.\n" +
      "1. Öffne den PR für Details\n\n" +
      `### **${CARD} Ship fertig ${CARD}**`;
    expect(detectWebHandoff(text)).toBeNull();
  });

  test("GitHub issue / commit links and localhost are excluded", () => {
    expect(detectWebHandoff("1. Open https://github.com/a/b/issues/12 and read it")).toBeNull();
    expect(detectWebHandoff("1. Open https://github.com/a/b/commit/abc123")).toBeNull();
    expect(detectWebHandoff("1. Open http://localhost:3000 in the browser")).toBeNull();
  });

  test("≥2 arrows with only a bare URL (no named service) is not enough", () => {
    expect(detectWebHandoff("Flow: https://example.com/a → login → dashboard")).toBeNull();
  });

  test("plain prose with neither service nor steps", () => {
    expect(detectWebHandoff("Anhören musst du sie also selbst")).toBeNull();
  });

  test("service named but no step language at all", () => {
    expect(detectWebHandoff("Supabase ist eine gute Wahl für dieses Projekt.")).toBeNull();
  });

  test("numbered list without a UI verb", () => {
    expect(detectWebHandoff("Supabase-Stand:\n1. Tabellen migriert\n2. RLS aktiv")).toBeNull();
  });

  test("step language but no service named", () => {
    expect(detectWebHandoff("1. Terminal öffnen\n2. npm install ausführen")).toBeNull();
  });

  test("non-string input", () => {
    expect(detectWebHandoff(null)).toBeNull();
    expect(detectWebHandoff(42)).toBeNull();
  });
});

describe("IMPERATIVE_RE — Unicode word boundaries", () => {
  test("öffnen / öffne match after a space (JS \\b is ASCII-only)", () => {
    expect(IMPERATIVE_RE.test("den Tab öffnen")).toBe(true);
    expect(IMPERATIVE_RE.test("öffne den Tab")).toBe(true);
  });

  test("not inside a longer word", () => {
    expect(IMPERATIVE_RE.test("Eröffnung")).toBe(false);
    expect(IMPERATIVE_RE.test("reopened")).toBe(false);
  });

  test("erstellen / erstelle match (#519 — 'create' German counterpart)", () => {
    expect(IMPERATIVE_RE.test("eine Datenbank erstellen")).toBe(true);
    expect(IMPERATIVE_RE.test("erstelle die Datenbank")).toBe(true);
    expect(IMPERATIVE_RE.test("wiederherstellen")).toBe(false);
  });
});

describe("matchService", () => {
  test("bare unambiguous names match as named services", () => {
    expect(matchService("Deploy via Vercel")).toEqual({ name: "Vercel", named: true });
  });

  test("ambiguous names require the qualifying phrase", () => {
    expect(matchService("Siehe GitHub Issue #12")).toBeNull();
    expect(matchService("In den GitHub Settings den Webhook anlegen")).toEqual({ name: "GitHub Settings", named: true });
  });

  test("a non-excluded URL is an unnamed service, named by its host", () => {
    expect(matchService("see https://dash.example.com/keys")).toEqual({ name: "dash.example.com", named: false });
  });

  test("a URL with a port keeps only the hostname, not the port", () => {
    expect(matchService("see https://dash.example.com:8443/keys")).toEqual({ name: "dash.example.com", named: false });
  });

  test("github.com settings pages still count", () => {
    expect(isExcludedUrl("https://github.com/settings/tokens")).toBe(false);
    expect(isExcludedUrl("https://github.com/a/b/settings/secrets/actions")).toBe(false);
    expect(isExcludedUrl("https://github.com/a/b/pull/3")).toBe(true);
  });
});

describe("step shapes", () => {
  test("numbered list needs a UI verb on a list item", () => {
    expect(hasNumberedUiSteps("1. Click Save\n2. Done")).toBe(true);
    expect(hasNumberedUiSteps("1. Tests grün\n2. Build ok")).toBe(false);
    expect(hasNumberedUiSteps("Click here.\n1. Tests grün")).toBe(false);
  });

  test("arrow chain needs at least two arrows", () => {
    expect(hasArrowChain("A → B → C")).toBe(true);
    expect(hasArrowChain("A → B")).toBe(false);
  });

  test("CRLF text is handled", () => {
    expect(detectWebHandoff("Upstash:\r\n1. Datenbank anlegen\r\n2. Key kopieren\r\n")).toEqual({ service: "Upstash" });
  });
});

describe("containsCompletionCard", () => {
  test("terminal title and the Desktop widget stand-in both count", () => {
    expect(containsCompletionCard(`### **${CARD} Fertig ${CARD}**`)).toBe(true);
    expect(containsCompletionCard(`${CARD} Fertig ${CARD}`)).toBe(true);
    expect(containsCompletionCard("no card")).toBe(false);
  });
});

describe("webGuideInvokedThisTurn", () => {
  const line = (entry) => JSON.stringify(entry);
  const user = (text) => line({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
  const skill = (name) => line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Skill", input: { skill: name } }] } });
  const said = (text) => line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });

  test("auto-guide this turn → true", () => {
    expect(webGuideInvokedThisTurn([user("connect upstash"), skill("auto-guide")].join("\n"))).toBe(true);
  });

  test("namespaced devops:auto-guide and the PR-2 name auto-guide → true", () => {
    expect(webGuideInvokedThisTurn([user("x"), skill("devops:auto-guide")].join("\n"))).toBe(true);
    expect(webGuideInvokedThisTurn([user("x"), skill("devops:auto-guide")].join("\n"))).toBe(true);
  });

  test("no Skill call this turn → false", () => {
    expect(webGuideInvokedThisTurn([user("connect upstash"), said("1. open upstash.com")].join("\n"))).toBe(false);
  });

  test("auto-guide invoked in an EARLIER turn does not count for this one", () => {
    const t = [skill("auto-guide"), user("next task"), said("1. open vercel.com")].join("\n");
    expect(webGuideInvokedThisTurn(t)).toBe(false);
  });

  test("empty / malformed transcript → false", () => {
    expect(webGuideInvokedThisTurn("")).toBe(false);
    expect(webGuideInvokedThisTurn("not json\nnull\n42")).toBe(false);
  });
});

describe("pending hand-off (card turns)", () => {
  let tmp;
  let saved;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "guide-pending-"));
    saved = { TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR };
    process.env.TMP = process.env.TEMP = process.env.TMPDIR = tmp;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("write → consume once → gone", () => {
    writePendingHandoff("s1", "Upstash");
    expect(consumePendingHandoff("s1")).toBe("Upstash");
    expect(consumePendingHandoff("s1")).toBeNull();
  });

  test("another session's record is not consumed", () => {
    writePendingHandoff("s1", "Upstash");
    expect(consumePendingHandoff("s2")).toBeNull();
    expect(consumePendingHandoff("s1")).toBe("Upstash");
  });

  test("a stale record is dropped", () => {
    writePendingHandoff("s1", "Upstash", Date.now() - 7 * 3600 * 1000);
    expect(consumePendingHandoff("s1")).toBeNull();
  });

  test("the hint is an offer, not a mandate", () => {
    const hint = buildPendingHint("Upstash");
    expect(hint).toContain("Upstash");
    expect(hint).toContain("auto-guide");
    expect(hint).not.toMatch(/MANDATORY/);
  });
});

// AUD-C042 / AUD-C059: both directions as tables.
describe("AUD-C042: web hand-offs that must be detected", () => {
  test.each([
    ["DE imperative erstelle", "Erstelle in Cloudflare einen API-Token mit Zone:Read.", "Cloudflare"],
    ["DE separable leg … an", "Bitte leg im Upstash-Dashboard einen API-Key an und kopier ihn mir hier rein.", "Upstash"],
    ["DE separable richte … ein, dotted domain", "Richte bei cron-job.org einen Cron-Job ein, der alle 5 Minuten /api/tick aufruft.", "cron-job.org"],
    ["DE separable gib … ein", "Gib im Stripe-Dashboard unter Webhooks das Secret ein.", "Stripe"],
    ["EN bot token", "You need to create a bot in the Discord Developer Portal and paste its token into .env.", "Discord Developer Portal"],
    ["a backticked host is a web target, not a local file", "1. Öffne `dashboard.stripe.com/apikeys` und kopiere den Secret Key.", "Stripe"],
  ])("chat: %s", (_label, text, service) => {
    expect(detectWebHandoff(text)).toEqual({ service });
  });

  test.each([
    ["open item, arrow chain", { open: ["Vercel → Settings → Environment Variables → `UPSTASH_REDIS_REST_URL` eintragen"] }, "Vercel"],
    ["userFinalTest numbered lines across items", { userFinalTest: ["1. Supabase-Dashboard öffnen", "2. Authentication → Providers → Google aktivieren"] }, "Supabase"],
    ["open item, DE imperative", { open: ["Leg im Supabase-Dashboard einen API-Key an"] }, "Supabase"],
    ["object with nested steps", { open: [{ title: "Upstash", steps: ["1. Upstash-Console öffnen", "2. Create Database klicken"] }] }, "Upstash"],
    ["a single string instead of a list", { open: "Erstelle in Cloudflare einen API-Token" }, "Cloudflare"],
  ])("card payload: %s", (_label, card, service) => {
    expect(detectCardHandoff(card)).toEqual({ service });
  });
});

describe("AUD-C059: local-code answers and offers must not trigger", () => {
  test.each([
    ["local numbered steps + a docs link", "Fix ist drin. Zum Testen:\n1. Öffne `src/config.ts` und setze `debug: true`.\n2. Starte `npm run dev`.\nDoku: https://vitejs.dev/config/"],
    ["local file steps naming the Stripe SDK", "Nächste Schritte im Code:\n1. Create a new file `src/payments.ts`\n2. Copy the handler below into it\nDer Handler nutzt das Stripe-SDK."],
    ["offer question", "Soll ich für Stripe noch einen Webhook-Handler erstellen?"],
    ["EN offer question", "Want me to create the Supabase API key handler as well?"],
    ["npm link + local steps", "1. Select the new `retry` option in `client.ts`\n2. Enable it via `RETRY=1`\nSiehe https://www.npmjs.com/package/p-retry"],
    ["self-performed report", "Ich habe in Cloudflare einen API-Token erstellt und in `.env` hinterlegt."],
    ["'leg' plus a word ending in -an", "Leg den Plan in Supabase-Notizen ab."],
  ])("%s", (_label, text) => {
    expect(detectWebHandoff(text)).toBeNull();
  });
});

// AUD-C060: the card's "Web-Guide starten" button sends this German prompt —
// it must route to auto-guide through the skill's own triggers.
describe("AUD-C060: the guide-button prompt routes to auto-guide", () => {
  test.each(["Führ mich per Web-Guide durch Upstash", "Führ mich per Web-Guide durch Discord Developer Portal"])("%s", async (prompt) => {
    const { routeMessage } = await import("./skill-trigger-router.js");
    const { loadAllSkills } = await import("./skill-meta.js");
    const skills = loadAllSkills(path.join(__dirname, "..", "..", "skills"));
    expect(routeMessage(prompt, skills).map((e) => e.skill)).toContain("auto-guide");
  });
});

describe("detectCardHandoff — open-item replies and hand-off verbs (#742)", () => {
  const twitch = { text: "Twitch-App registrieren (public, Redirect http://localhost) und Client-ID als SCC_TWITCH_CLIENT_ID liefern", reply: "Führ mich per Web-Guide durch die Twitch-App-Registrierung." };
  const secret = { text: "ANTHROPIC_API_KEY als Secret in Supabase sc-companion setzen (KI-Fallback des Event-Scrapers)", reply: "Führ mich per Web-Guide durch das Supabase-Secret." };

  test("the issue items each yield a hand-off", () => {
    expect(detectCardHandoff({ open: [twitch] })).not.toBeNull();
    expect(detectCardHandoff({ open: [secret] })).not.toBeNull();
    expect(detectCardHandoff({ open: [twitch, secret] })).not.toBeNull();
  });

  test("reply trigger phrase alone is enough (de + en)", () => {
    expect(detectCardHandoff({ open: [{ text: "Irgendwas", reply: "Führ mich per Web-Guide durch die Twitch-App-Registrierung." }] }))
      .toEqual({ service: "Twitch Developer Console" });
    expect(detectCardHandoff({ open: [{ text: "Do the thing", reply: "Guide me through the Acme dashboard setup." }] }))
      .toEqual({ service: "Acme dashboard setup" });
  });

  test("unrelated replies and non-open lists do not trigger", () => {
    expect(detectCardHandoff({ open: [{ text: "Nachbessern", reply: "Bitte die Tests anpassen." }] })).toBeNull();
    expect(replyHandoff({ reply: "Führ mich per Web-Guide durch X" })).toEqual({ service: "X" });
    expect(replyHandoff("Guide me through X")).toBeNull();
  });

  test("prose with the new verbs is detected", () => {
    expect(detectWebHandoff("Secret in Supabase setzen")).not.toBeNull();
    expect(detectWebHandoff("Please register the app at Twitch.")).not.toBeNull();
    expect(detectWebHandoff("Ich habe die Twitch-App registriert und das Secret in Supabase gesetzt.")).toBeNull();
    expect(detectWebHandoff("Soll ich das Secret in Supabase setzen?")).toBeNull();
  });

  test("the new verbs still hit as imperatives and infinitives", () => {
    expect(hasHandoffSentence("Please set the secret in Supabase.")).toEqual({ service: "Supabase" });
    expect(hasHandoffSentence("Set the API key in Vercel.")).toEqual({ service: "Vercel" });
    expect(hasHandoffSentence("You need to set the secret in Supabase.")).toEqual({ service: "Supabase" });
    expect(hasHandoffSentence("Setze das Secret in Supabase.")).toEqual({ service: "Supabase" });
    expect(hasHandoffSentence("Provide the client ID from the Twitch developer console."))
      .toEqual({ service: "Twitch Developer Console" });
  });

  test("past-tense 'set', descriptive 'provide' and first-person narration are no hand-off", () => {
    expect(hasHandoffSentence("I set the token in Vercel.")).toBeNull();
    expect(hasHandoffSentence("I've set the secret in Supabase.")).toBeNull();
    expect(hasHandoffSentence("Supabase will provide a token after sign-up.")).toBeNull();
    expect(hasHandoffSentence("Ich setze das Secret in Supabase.")).toBeNull();
    expect(hasHandoffSentence("Ich registriere jetzt die Twitch-App.")).toBeNull();
    expect(hasHandoffSentence("I need to set the secret in Supabase.")).toBeNull();
    expect(hasHandoffSentence("Let me register the app at Twitch.")).toBeNull();
    expect(hasHandoffSentence("Supabase wird dir einen Token liefern.")).toBeNull();
    expect(hasHandoffSentence("I need you to set the secret in Supabase.")).toEqual({ service: "Supabase" });
  });

  test("an imperative after a list number or an earlier sentence still hits", () => {
    expect(detectWebHandoff("1. Set the token in Vercel.")).not.toBeNull();
    expect(detectWebHandoff("Done. Set the secret in Supabase.")).not.toBeNull();
  });

  test("a bare 'app' and the plain word 'twitch' are no credential or service", () => {
    expect(hasHandoffSentence("Set the Vercel app to use Node 20.")).toBeNull();
    expect(hasHandoffSentence("Die App soll die Daten aus Supabase liefern.")).toBeNull();
    expect(hasHandoffSentence("Fix the twitch in the scroll animation; set the app flag.")).toBeNull();
    expect(hasHandoffSentence("Twitch embed: set the app id in the player.")).toBeNull();
    expect(hasHandoffSentence("Set the token for the app on Vercel.")).toEqual({ service: "Vercel" });
    expect(hasHandoffSentence("Please set the app on Vercel to Node 20.")).toBeNull();
    expect(matchService("Use the Twitch client library.")).toBeNull();
  });

  test("the reply's service is its first line, trimmed and never empty", () => {
    expect(replyHandoff({ reply: "Führ mich per Web-Guide durch die Twitch-App.\nDanach Client-ID eintragen." }))
      .toEqual({ service: "Twitch Developer Console" });
    expect(replyHandoff({ reply: "Guide me through the Acme portal?!\nThen paste the key." }))
      .toEqual({ service: "Acme portal" });
    expect(replyHandoff({ reply: "Führ mich per Web-Guide durch die" })).toBeNull();
    expect(replyHandoff({ reply: `Guide me through ${"x".repeat(200)}` }).service.length).toBeLessThanOrEqual(80);
  });
});

describe("detectCardHandoff — natural replies, explicit flag, Discord spellings (#1084)", () => {
  const discord = { text: "Soll ich dich durch den Logo-Upload im Discord-Portal führen?", reply: "Ja, führ mich durch den Discord-Logo-Upload." };

  test("the verbatim issue payload yields the Discord hand-off", () => {
    expect(detectCardHandoff({ open: [discord] })).toEqual({ service: "Discord Developer Portal" });
  });

  test("an explicit guide flag wins over any wording", () => {
    expect(detectCardHandoff({ open: [{ text: "Logo hochladen?", guide: "web", service: "Discord Developer Portal" }] }))
      .toEqual({ service: "Discord Developer Portal" });
    expect(detectCardHandoff({ open: [{ text: "Soll ich dich durch den Upload im Discord-Portal führen?", guide: "web" }] }))
      .toEqual({ service: "Discord Developer Portal" });
    expect(detectCardHandoff({ open: [{ text: "Acme-Dashboard: Webhook anlegen?", guide: "web" }] }))
      .toEqual({ service: "Acme-Dashboard: Webhook anlegen?".replace(/[?]$/, "") });
    expect(detectCardHandoff({ open: [{ text: "Soll ich dich durch den Upload führen?" }] })).toBeNull();
  });

  test("leading assent and the explicit form", () => {
    expect(replyHandoff({ reply: "Ja, führ mich per Web-Guide durch Stripe." })).toEqual({ service: "Stripe" });
    expect(replyHandoff({ reply: "Yes, guide me through Stripe" })).toEqual({ service: "Stripe" });
  });

  test("the bare form needs a known web service", () => {
    expect(replyHandoff({ text: "Supabase-Secret setzen?", reply: "Führe mich durch das Secret." })).toEqual({ service: "Supabase" });
    expect(replyHandoff({ text: "Code erklären?", reply: "Ja, führ mich durch den Code." })).toBeNull();
    expect(detectCardHandoff({ open: [{ text: "Nachbessern", reply: "Ja, bitte die Tests anpassen." }] })).toBeNull();
  });

  test("Discord spellings match, a bare 'Discord' does not", () => {
    for (const t of ["im Discord-Portal", "im Discord Developer-Portal", "im Discord-Entwicklerportal", "Discord Developer Portal", "den Discord-Bot"]) {
      expect(matchService(t)).toEqual({ name: "Discord Developer Portal", named: true });
    }
    expect(matchService("Send a Discord message")).toBeNull();
  });
});

describe("detectCardHandoff — arrows and service in the same item (#900)", () => {
  const path1 = "Data Uploader 0.62.0 (Alpha) laufen lassen → Codex → Carrack / Hammerhead → Abschnitt Deckplan prüfen (Deck-Reiter, Räume, Raumliste)";
  const verify = "Live-Version auf sc-companion.vercel.app = v0.165.0 prüfen (Watcher läuft)";

  test("an in-app path and a provider URL to verify in different items do not trigger", () => {
    expect(detectCardHandoff({ userFinalTest: [path1, verify] })).toBeNull();
    expect(detectCardHandoff({ userFinalTest: [path1] })).toBeNull();
    expect(detectCardHandoff({ userFinalTest: [verify] })).toBeNull();
  });

  test("a single item with the arrow path still hits", () => {
    expect(detectCardHandoff({ userFinalTest: ["Vercel → Settings → Environment Variables → CRON_SECRET anlegen"] }))
      .toEqual({ service: "Vercel" });
  });
});

describe("detectCardHandoff — setup steps in unknown web UIs (#905)", () => {
  const redirect = "Bei Enable Banking die Redirect-URL https://my.home-assistant.io/redirect/oauth hinterlegen";
  const hacs = "In HACS als benutzerdefiniertes Repository installieren, altes Add-on deinstallieren, HA neu starten";
  const dkb = "Unter Geräte & Dienste → Finance → „Bank hinzufügen“ DKB verbinden und prüfen, dass Giro und Visa erscheinen";

  test("a setup verb with a URL names the place as the service", () => {
    expect(detectCardHandoff({ userFinalTest: [redirect] })).toEqual({ service: "Enable Banking" });
  });

  test("a setup verb with a UI path and a quoted label hits", () => {
    expect(detectCardHandoff({ userFinalTest: [dkb] })).toEqual({ service: "Geräte & Dienste" });
  });

  test("the session's three items offer a guide", () => {
    expect(detectCardHandoff({ userFinalTest: [redirect, hacs, dkb] })).not.toBeNull();
  });

  test("a setup verb without URL, path or quoted label stays quiet", () => {
    expect(setupStepHandoff(hacs)).toBeNull();
    expect(setupStepHandoff("Das Paket lokal installieren und neu starten")).toBeNull();
  });

  test("reports, offers, verification and local targets do not trigger", () => {
    expect(setupStepHandoff("Ich habe die Redirect-URL https://example.com/cb bei Enable Banking hinterlegt.")).toBeNull();
    expect(setupStepHandoff("Soll ich die Redirect-URL https://example.com/cb hinterlegen?")).toBeNull();
    expect(setupStepHandoff("Live-Version auf https://example.com prüfen")).toBeNull();
    expect(setupStepHandoff("In `src/config.ts` die URL https://example.com/cb eintragen")).toBeNull();
    expect(setupStepHandoff("Add the badge from https://github.com/acme/repo to the README")).toBeNull();
    expect(setupStepHandoff("Install the package from https://www.npmjs.com/package/foo")).toBeNull();
    expect(setupStepHandoff("Install it as described on https://docs.example.com/setup")).toBeNull();
  });
});

describe("a card item that waits for a missing credential (#1371)", () => {
  const item = {
    text: "E-Mail-Erinnerungen bleiben aus, bis SENDGRID_API_KEY als Edge-Function-Secret gesetzt ist",
    reply: "Richte bitte SendGrid für die E-Mail-Erinnerungen ein.",
  };
  const hit = (open) => detectCardHandoff({ open: [open] });

  test("the reported payload is a SendGrid step", () => {
    expect(hit(item)).toEqual({ service: "SendGrid" });
    expect(hit(item.text)).toEqual({ service: "SendGrid" });
    expect(detectCardHandoff({ userFinalTest: [item.text] })).toEqual({ service: "SendGrid" });
    expect(openItemGuideService(item)).toBe("SendGrid");
  });

  test("de + en wordings, the variable names the service", () => {
    for (const t of [
      "STRIPE_SECRET_KEY fehlt noch",
      "STRIPE_SECRET_KEY muss noch gesetzt werden",
      "Der API-Key von Stripe ist noch nicht hinterlegt",
      "Payments stay off until STRIPE_API_KEY is set",
      "STRIPE_SECRET_KEY is not yet configured",
      "The Stripe API key is still missing",
    ]) expect(hit(t), t).toEqual({ service: "Stripe" });
  });

  test("an unknown provider is no hand-off, but is named for the author", () => {
    expect(hit("ACME_API_KEY fehlt")).toBeNull();
    expect(unguidedCredentialItem({ open: [{ text: "ACME_API_KEY fehlt" }] })).toBe("ACME_API_KEY fehlt");
    expect(unguidedCredentialItem({ userFinalTest: [{ action: "Client-Secret von Acme anlegen" }] })).toBe("Client-Secret von Acme anlegen");
    expect(unguidedCredentialItem({ open: [{ text: "ACME_API_KEY fehlt", guide: "web", service: "Acme" }] })).toBeNull();
    expect(hit({ text: "ACME_API_KEY fehlt", guide: "web", service: "Acme" })).toEqual({ service: "Acme" });
  });

  test('guide: "none" wins over every wording', () => {
    const none = { ...item, guide: "none" };
    expect(hit(none)).toBeNull();
    expect(openItemGuideService(none)).toBeNull();
    expect(unguidedCredentialItem({ open: [{ text: "ACME_API_KEY fehlt", guide: "none" }] })).toBeNull();
    expect(hit({ text: "API-Token in Cloudflare anlegen", reply: "Führ mich per Web-Guide durch Cloudflare", guide: "none" })).toBeNull();
    expect(detectCardHandoff({
      open: [none],
      validation: [{ requirement: "Mails", status: "partial", waitsOn: "user", evidence: "SendGrid API-Key anlegen" }],
    })).toBeNull();
  });

  test("no hit: usage, design tokens, set already, set or offered by Claude, a CLI command", () => {
    for (const t of [
      "Der Token-Verbrauch fehlt in der Übersicht",
      "Design-Tokens für den Dark Mode sind noch nicht gesetzt",
      "SENDGRID_API_KEY ist gesetzt, die Mails laufen",
      "Ich habe ACME_API_KEY als Secret hinterlegt",
      "Soll ich ACME_API_KEY als Secret setzen?",
      "`gh secret set ACME_API_KEY` ausführen, es fehlt im Repo",
      "`ACME_API_KEY=test` fehlt in der Beispieldatei",
      "Im API-Key-Dialog fehlt der Abstand",
      "PRIMARY_KEY fehlt in der Tabelle",
      "JWT secret wird aus der Config gelesen, Test fehlt",
      "Secret im Vault rotieren, fehlt noch ein Runbook",
      "Once the secret scanner is added, we can merge",
    ]) {
      expect(hit(t), t).toBeNull();
      expect(unguidedCredentialItem({ open: [t] }), t).toBeNull();
    }
    // The reply is addressed to Claude: it never makes the item a user step.
    const offer = { text: "Soll ich das Secret setzen?", reply: "Ja, setze das Secret." };
    expect(unguidedCredentialItem({ open: [offer] })).toBeNull();
  });
});

// Replies that blocked the stop although the user had nothing to do on a website.
describe("detectWebHandoff — a report is no hand-off", () => {
  test.each([
    "1. Öffne https://shop.vercel.app\n2. Klick auf Login\n3. Prüfe den Text",
    "1. Open https://shop.netlify.app on your phone\n2. Click Start",
    "Supabase liefert die Daten → der Server prüft sie → die Seite zeigt sie.",
    "Vercel → Build → Deploy läuft jetzt in 40 Sekunden statt 90.",
    "Du musst bei Supabase keinen API-Key anlegen, der alte gilt noch.",
    "You do not need to create a Vercel token.",
    "Die Firebase-Regeln erstellen jetzt pro Nutzer einen Token.",
    "The tests create a Supabase account per run.",
    "Der neue Dialog kann Accounts anlegen, die Daten liegen in Supabase.",
    "Wenn du willst, kann ich bei Stripe den Webhook anlegen.",
  ])("%j", (text) => {
    expect(detectWebHandoff(text)).toBeNull();
  });

  test.each([
    ["Du musst den Token in Vercel anlegen.", "Vercel"],
    ["Den API-Key in Stripe anlegen und mir schicken.", "Stripe"],
    ["Falls du noch kein Konto hast, leg bei Supabase eins an und kopier den API-Key.", "Supabase"],
    ["1. Öffne https://vercel.com/account/tokens\n2. Klick auf Create", "Vercel"],
    ["Geh in Vercel → Settings → Domains.", "Vercel"],
    ["1. Öffne https://console.cloud.google.com/apis\n2. Trag https://shop.vercel.app/callback ein", "console.cloud.google.com"],
  ])("still a hand-off: %j", (text, service) => {
    expect(detectWebHandoff(text)).toEqual({ service });
  });
});
