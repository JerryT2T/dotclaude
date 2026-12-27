/**
 * @module ship-intent
 * @version 0.7.0
 * @description The one ship-intent classifier for user prompts. Shared by
 *   `prompt.ship.detect` (which turns the intent into a Skill('devops:do-ship')
 *   instruction) and `prompt.flow.title-work` (which marks the sidebar with
 *   `⏳ ➜ 🚀 ` instead of the bare `⏳ ` when the prompt IS a ship).
 *   One list, so the two hooks can never disagree about what a ship prompt is.
 *
 *   Only the direct keywords live here. The "affirmation after a completion
 *   card" path ("ja", "go", …) needs the session's edit counter and stays in
 *   prompt.ship.detect — the title of an affirmed ship is set by the ship
 *   skill's Pre-Step C, which the hook instruction leaves in place.
 *
 *   Target channel (PR 2 of the skill restructure, promote folded into
 *   do-ship): a ship goes to alpha; naming beta or stable ("ship stable",
 *   "promote to beta", "release beta", "auf stable heben", `/promote stable`,
 *   `/do-ship stable`) means "ship if anything is unshipped, then promote".
 *   `parseShipRequest` reads that channel. A channel word only counts as the
 *   OBJECT of a ship/promote/release/heben verb (or after "auf/nach/to" in a
 *   prompt that already orders a ship) and only when a sentence boundary or a
 *   filler word follows it — "the stable API", "stable release notes" and
 *   "promote the idea to the team" stay silent. A NEGATED channel ("ship,
 *   aber nicht auf stable", "don't promote to stable", "ohne promote",
 *   "/do-ship not stable") is no channel — a plain ship to alpha; stable
 *   tags are irreversible, so a doubt resolves downwards. A version counts
 *   only adjacent to the promotion phrase ("promote stable 0.170.2",
 *   "0.170.2 auf stable") and makes the run promotion-only.
 */

const { maskNonProse } = require('./issue-refs');
const { ownWords } = require('./prompt-text');
const { foldUmlauts, NEGATION_TOKEN, NEGATION_WINDOW, words, clauseAt, dropWaived, isRefused } = require('./prompt-clause');

/** A slash invocation of the do-ship skill — `/do-ship`, `/devops:do-ship` or the
 *  pre-PR-2 `/ship`, with or without arguments. Matched on the raw prompt
 *  start, case-insensitively. */
const SHIP_SLASH = /^\s*\/(?:devops:)?(?:do-)?ship\b/i;

/** The pre-PR-2 `/promote` (now do-ship mode `promote`) anywhere in the
 *  prompt — at the start or mid-prompt ("jetzt /promote stable"), never as a
 *  path segment. Group 2 = the text after it (the channel argument). */
const PROMOTE_SLASH = /(^|[\s([{>])\/(?:devops:)?promote\b(.*)$/is;

/** A keyword counts as an ORDER only in a prompt up to this length. "ship it",
 *  "ab damit", the card's button prompts — orders are short. A long prompt
 *  that mentions a ship in passing ("the project ship extension …", "… und
 *  NICHT erneut geshipped … ein ship war") describes work, and marking it
 *  🚀 Shipping put the wrong process on the sidebar (observed 2026-09-21).
 *  The slash form has no limit. */
const KEYWORD_MAX_CHARS = 160;

/** Direct ship keywords (de + en). Tested on the lower-cased prompt. */
const SHIP_KEYWORDS = Object.freeze([
  /\bship\b/,
  /\bship(?:pen|pe)\b/,
  /\bab\s+damit\b/,
  /\bmach\s+(?:(?:bitte|mal|jetzt)\s+)?(?:nen?|einen?)\s+pr\b/,
  /\bmerge\s+it\b/,
  /\bpush\s+and\s+merge\b/,
  /\bdas\s+kann\s+rein\b/,
  /\bfertig\b/,
  /\bausliefern\b/,
  /\braushauen\b/,
  /\brelease\b/,
  /\bpr\s+erstellen\b/,
]);

/** Right before the keyword these make it a noun: "der letzte ship", "beim
 *  shippen", "the ship". */
const NOUN_BEFORE = /(?:^|\s)(?:(?:der|dem|des|ein|eine[nmr]?|nen|kein|mein|dein|unser|jede[rmn]?|diese[rmsn]?|beim|zum|vom|am|im|mit|nach|vor|seit|the|an?|my|our|your|every|each|last|letzte[rnms]?|button|dialog|befehl|command)|(?:der|den|dem|die|das|the|an?|my|our)\s+(?:last|new|old|next|first|current|letzte[nrms]?|neue[nrms]?|nächste[nrms]?|erste[nrms]?|alte[nrms]?))\s+$/;
/** Right after the keyword these make it the subject or a compound: "das
 *  shippen dauert", "ship hook", "the ship is". */
const NOUN_AFTER = /^[\s-]+(?:skill|hook|script|skript|workflow|command|befehl|button|dialog|modal|card|karte|page|seite|detail|details|model|modell|name|names|list|liste|type|typ|detection|detect|intent|step|schritt|pipeline|prozess|process|log|logs|title|titel|status|agent|gate|guard|check|notes|date|dauert|dauerte|ging|geht|klappt|klappte|lassen|hat|hatte|ist|war|wird|läuft|lief|fehlt|hängt|schlägt|bricht|is|was|has|failed|fails)(?![\p{L}])/u;
/** "das ship im hangar" is a noun, "mach das ship" and "das ship bitte" are not. */
const DAS_SHIP = /(?:^|\s)das\s+$/;
/** A time that is not now. */
const LATER = '(?:morgen|übermorgen|später|nachher|tomorrow|later|tonight|heute\\s+(?:abend|nacht)|(?:nächste[nrs]?|next|am|on)\\s+(?:woche|week|monat|month|mon|diens|mitt|donners|frei|sams|sonn|tues|wednes|thurs|fri|satur|sun)\\p{L}*|erst\\s+(?:wenn|nach|am|nächste\\p{L}*))';
/** Put off: "shippen erst morgen", "ship it tomorrow", "ship das erst wenn ich
 *  ja sage". "ship und mach morgen weiter" puts off something else. */
const LATER_AFTER = new RegExp(`^(?!\\s+(?:und|and)\\s+(?:\\p{L}+\\s+)?(?:morgen|später|tomorrow|later)\\s+(?:weiter|schauen|sehen|machen|continue|we)(?!\\p{L}))(?:\\s+\\p{L}+){0,4}?\\s+${LATER}(?!\\p{L})`, 'u');
/** "ship das nicht erst morgen", "ship it today not tomorrow": now. */
const NOT_LATER = /^(?:\s+(?:it|this|das|es|den|die|heute|today|now|jetzt|bitte))*\s+(?:nicht\s+erst|not)\s+(?:morgen|später|nachher|tomorrow|later)(?!\p{L})/u;
/** The order is taken back: "ship das, aber erst morgen", "shippen, lieber
 *  doch nicht", "ship das nein warte". Tested on the rest of the prompt. */
const TAKEN_BACK = new RegExp(`^(?:\\s+(?:it|this|das|es|den|die|jetzt|bitte|now|please))*[\\s,;:.!…–—-]+(?:(?:aber|but|or|oder|nein|no|oh|ach|doch|lieber|besser|rather|bitte|nee?|äh|halt)\\s+)*(?:${LATER}(?=\\s*(?:$|[.,!]))|erst\\s+(?:${LATER}|wenn|nach)(?!\\p{L})|(?:noch\\s+|jetzt\\s+)?nicht(?=\\s*(?:$|[.,!]|jetzt|heute|sofort|bevor))|not\\s+(?:yet|now|today|before)(?!\\p{L})|(?:warte|wait|stopp?)(?=\\s*(?:$|[.,!]|noch|mal|kurz|doch|bitte)))`, 'u');
/** "ship oder nicht", "shippen oder lieber warten". */
const OR_NOT = /^(?:\s+\p{L}+){0,2}\s+(?:oder|or)\s+(?:nicht|not|lieber|besser|rather|noch|warten|wait)(?!\p{L})/u;
/** "sollen wir das shippen", "kann man shippen", "is it safe to ship": a
 *  question, whose "?" dictation drops. "können wir das shippen" stays a polite order. */
const ASKED_BY_VERB = /^\s*(?:(?:und|and|ok|okay|also|so|hey)\s+)*(?:(?:sollen|sollten|wollen|müssen|dürfen)\s+wir|(?:soll|sollte|muss|darf|kann|könnte)\s+(?:ich|man)|(?:should|shall|do|must|may|did|have|are|were)\s+(?:we|i|you|they)|(?:can|could|am)\s+i|(?:is|was)\s+(?:it|this|that)|(?:ist|war)\s+(?:es|das)|(?:bist|hast|warst)\s+du|(?:sind|haben)\s+wir)\s/;
/** "bevor wir das shippen", "ob wir shippen", "tell me when you ship it": the occasion. */
const OCCASION = /(?:^|\s)(?:ob|bevor|ehe|falls|wenn|sobald|nachdem|bis|dass|if|before|after|when|whenever|once|until|unless|whether|wann|wie|how|was|what)\s+(?:wir|ich|du|ihr|man|er|sie|we|i|you|they|he|she|claude)\s+(?:(?:das|es|dies|this|that|it|jetzt|now|dann|gleich|can|could|may|should|would|actually|noch|mal|wieder|den|die|the|branch|version|fix)\s+)*$/;
/** "ich wollte shippen", "claude will immer shippen": told, not ordered. */
const TOLD = /(?:^|\s)(?:wollte|wollten|wanted|wants|(?:er|sie|man|claude|he|she)\s+(?:will|möchte|soll|kann))\s|\blass\s.*\b(?:thread|agent|session|chat)\s/;
/** "der agent soll shippen", "does it ship with tests": somebody else does it. */
const BY_OTHERS = /(?:^|\s)(?:soll|wird|should|does)\s/;
const BY_US = /(?:^|\s)(?:du|wir|ich|you|we|i)\s/;
/** "ship it once i say so" waits for a word that has not come. */
const ON_MY_WORD = /\s(?:once|after|when|if|unless|until|wenn|sobald|falls|bis)\s+(?:i|ich)\s+(?:\S+\s+){0,2}(?:say|said|sag\p{L}*|ok|okay|approve\p{L}*|confirm\p{L}*|bestätig\p{L}*|freigeb\p{L}*)(?!\p{L})/u;
/** "nichts shippen", "ab wann können wir shippen", "stopp den ship", "ship abbrechen". */
const NOTHING_BEFORE = /(?:^|\s)(?:nichts|nix|nothing)\s+(?:mehr\s+)?$|(?:^|\s)(?:ab|bis|seit)\s+wann\s|(?:^|\s)(?:stopp?|cancel|abort|pause)\s+(?:the|den|das|diesen|this)\s+$|^\s*(?:stopp?|cancel|abort|pause|halt|abbrechen)\s+$/;
const NEVER_MIND = /(?:^|\s)(?:vergiss|forget|skip|spar\s+dir|lass)\s+(?:(?:das|den|the)\s+)?$/;
const CALLED_OFF = /^\s+(?:abbrechen|stoppen|stopp|canceln|cancel|pausieren|verschieben|verboten)(?!\p{L})/u;
/** "bereit zu shippen", "ready to ship" order nothing; "i want you to ship it" does. */
const TO_BEFORE = /(?:^|\s)(?:zu|to)\s+$/;
const TO_ORDER = /(?:\b(?:want|need|like|time|zeit|good|free|ahead|have)\s+(?:(?:you|us)\s+)?|\b(?:vergiss|don[’']?t|do\s+not)\s+(?:nicht|forget)\s+(?:to\s+)?|\bnicht\s+vergessen\s+)(?:das\s+|es\s+)?(?:zu|to)\s+$/;
/** "wir shippen zu viel js" tells; "wir shippen das jetzt" decides. */
const SUBJECT_BEFORE = /(?:^|\s)(?:wir|ich|ihr|we|i|they|you)\s+$/;
const DECIDED_AFTER = /^\s*$|^\s+(?:it|this|that|das|es|jetzt|now|heute|today|alles|everything|also)(?!\p{L})/u;
/** A label or a compound: "der button ship it", "space ship". */
const LABEL_BEFORE = /(?:^|\s)(?:button|knopf|label|called|named|heißt|steht|says|space)\s+$/;
/** What may follow "ship"/"shippen" in an order. Anything else makes it a noun
 *  or an everyday verb ("ship preise falsch", "ship a smaller bundle"). */
const SHIP_AFTER = /^\s*$|^\s+(?:am\s+(?:ende|schlu(?:ss|ß))|zum\s+schlu(?:ss|ß)|at\s+the\s+end|[#\d]|v\d|\/|it|this|that|these|those|the|my|our|all|both|everything|only|just|now|please|and|then|to|today|right|when|once|if|without|with|again|also|anyway|straight|directly|before|but|for|das|dies|diese[nrsm]?|es|den|die|dem|der|mein\p{L}*|unser\p{L}*|deine?|alles|alle|beide[sn]?|nur|jetzt|bitte|mal|und|dann|danach|auf|nach|zu|heute|sofort|direkt|gleich|wenn|sobald|ohne|mit|auch|nochmal|erneut|wieder|einfach|so|trotzdem|aber|doch|komplett|los|halt|ruhig|endlich|kurz|schnell|punkt|danke|thanks|wir|kannst|nicht|not|warum|sonst|damit|weil|shippen|ship|alpha|beta|stable|stuff|changes|fixes|as|als|erst\p{L}*|schon\p{L}*|in|im|über|von|vom|inkl\p{L}*|including|samt|trotz|despite|from|what\p{L}*|was|your|each|every|first|per|via|pr|feature)(?!\p{L})/u;
/** "ship kinetiq", "ship gerne": one free word after a ship that opens its clause. */
const SHIP_ONE_WORD = /^\s+\p{L}+\s*$/u;
/** What may follow "ab damit", "das kann rein", "merge it" in an order: "ab
 *  damit in den müll", "das kann rein technisch nicht gehen", "merge it into
 *  one component" are none. */
const DONE_AFTER = /^\s*$|^\s+(?:bitte|please|jetzt|now|so|mal|und|and|then|dann|danke|thanks|wenn|when|once|if|aber|but|einfach|denke|glaube?|von\s+mir|für\s+mich|auf|to|into|nach|in)(?!\p{L})/u;
const ELSEWHERE_AFTER = /^\s+(?:auf|to|into|nach|in)\s+(?!(?:den\s+|die\s+|the\s+)?(?:main|master|alpha|beta|stable|github|prod\p{L}*|live)(?!\p{L}))/u;
/** "den alten code raushauen", "die bilder ausliefern" have an object of their own. */
const OUT_ORDER = /^(?:\s*(?:ok|okay|ja|gut|so|und|dann|also|bitte|jetzt|einfach|direkt|sofort|gleich|heute|noch|mal|endlich|kannst|könntest|du|wir|können|das|es|alles|ding|ganze|release|version|update|lass|uns|den|die|fix|neue)(?!\p{L}))*\s*$/u;
/** "mach /do-ship": the slash form inside a prompt, led by nothing but fillers. */
const SLASH_LEAD = /^\s*(?:(?:ok|okay|ja|und|dann|bitte|jetzt|mach|mache|run|starte|führe?|nutze|use|please|then|now|and|mal|das|mit)\s+)*$/;
/** "bitte einen pr erstellen": the article belongs to the PR. */
const PR_LEAD = /^\s*(?:(?:ok|okay|ja|und|dann|bitte|jetzt|mal|kannst|du)\s+)*(?:einen?|nen?|den)\s+$/;

/** "bitte nicht den anderen branch einfach shippen": a clause that opens with the refusal. */
const OPENS_REFUSED = /^\s*(?:(?:bitte|aber|und|also|please|but|and)\s+)*(?:nicht|nie|not|never|don[’']?t|do\s+not)\s/;

/** Is the hit only talked about, put off or taken back in its sentence?
 *  `rest`: the prompt after the hit, `lead`: the prompt before it. */
function isOnlyTalk(before, after, rest, lead) {
  if (NOT_LATER.test(after)) return false;
  const near = before.split(/\s(?:dann|then|also)\s/).pop();
  return LATER_AFTER.test(after) || TAKEN_BACK.test(rest) || OR_NOT.test(after) || ON_MY_WORD.test(after) || ON_MY_WORD.test(` ${lead}`.slice(-60))
    || ASKED_BY_VERB.test(near) || OCCASION.test(near) || NOTHING_BEFORE.test(near) || CALLED_OFF.test(after) || (NEVER_MIND.test(near) && !/\blass\s+(?:das\s+)?$/.test(near)) || TOLD.test(near) || (BY_OTHERS.test(near) && !BY_US.test(near))
    || (TO_BEFORE.test(before) && !TO_ORDER.test(before));
}

/** Every word an order is made of besides its verb. The lists above know how a
 *  ship is talked about; this one knows how it is ordered. A clause with any
 *  other word ("auf stable heben finde ich zu früh", "ship it when legal
 *  approves") is no mandate, only a hint. */
const ORDER_WORDS = new Set(`
  it this that these those the a all both everything only just now please again also anyway straight directly right away quickly immediately asap today already first
  us me you i we can could would let's lets go ahead want need like to have time is are looks look good great fine perfect lgtm cool sure alright ok okay yes yep yeah thanks thank done ready green pass passes passed passing through tests test ci build when once if as with without asking questions for from here my our your their finally
  das dies diese diesen dieses dieser es den die dem der ein eine einen nen ne en mein meine meinen unser unsere unseren dein deine alles alle beide beides ganze ganzen nur jetzt bitte mal doch dann danach auch nochmal erneut wieder einfach so halt ruhig gerne gern endlich kurz schnell sofort direkt gleich heute noch erstmal schonmal schon eben trotzdem egal genau komplett durch los gehts geht's zusammen einmal
  du ich wir uns kannst könntest würdest magst darfst sollst solltest kann können könnten sollten möchte will würde dass lass mach mache macht ja jo jap jep gut super passt passen klar danke dir nun hey claude hallo sieht aus gefällt mir läuft ist sind bin bist war wenn sobald grün fertig tests getestet ci wie besprochen gesagt immer geplant abgemacht gestern vorhin sonst ohne rückfrage rückfragen fragen warten zu mit meinetwegen aus bis auf nach in ins im für mich nein nee vergessen forget vergiss don't dont wants
  und and then also sondern aber but weiter muss raus
  branch fix fixes feature version stand aktuellen aktuelle neue neuen current latest änderungen änderung changes change stuff sache ding pr mr commit commits release worktree punkt teil rest changelog patch minor major main master github channel kanal prod production live run führe führ starte nutze use ausführen aus draus weitere weiteren tests bescheid
  ship shippen shippe /ship /do-ship do-ship promote promoten /promote heben bringen releasen mergen committen alpha beta stable hintergrund background subagent inline von vom what we have der
  hotfix wirklich dafür one into ungeprüft unverified waiting running test's result dependabot branches beiden two each per via als inkl inklusive samt including trotz despite even red roten rote warnung create make cut do erstelle erstell should müssen need test testen page dialog button detail menü wir
  denke glaube think sagen i'd war wars that's hab habe there here einem rutsch deploy skipchecks neues new
`.trim().split(/\s+/));
/** "den login fix", "the new sidebar feature": a named piece of work. */
const NAMED_WORK = /(?:^|\s)(?:den|die|das|the|my|meinen?|unseren?|diesen?|this)\s+(?:[\p{L}\d-]+\s+){1,2}?(?:fix|fixes|feature|branch|version|änderung(?:en)?|changes?|pr|stand)(?!\p{L})/gu;
/** What follows the order limits it, unless it is one of SAFE_TAIL. */
const LIMITS_IT = /^[\s,;:.!…–—-]*(?:aber|but|oder|or|nein|no|nope|doch|lieber|erst|frühestens|warte|wait|stopp?|halt|nicht|not|don[’']?t|außer|except|unless|falls|if|wenn|when|sobald|once|nachdem|after|bevor|before|until|till|bis|hm+|moment|vielleicht|maybe|perhaps|morgen|übermorgen|später|nächste\p{L}*|irgendwann|sometime|eventually|only|nur|sofern|solange|vorausgesetzt|provided|assuming)(?!\p{L})/u;
const SAFE_TAIL = /^[\s,;:.!…–—-]*(?:(?:aber|but|and|und|bitte|please)\s+)*(?:(?:nicht|do\s+not|not|don[’']?t|no|kein\p{L}*)\s+(?:nur|only|just|auf|nach|to|das|den|die|the|wieder|nochmal|erst|mehr|lange|warten|wait|fragen|ask|need|vergessen|forget|morgen|später|tomorrow|later|alpha|beta|stable|promot\p{L}*)|morgen\s+(?:geht|machen|weiter)|trotzdem|anyway|nur\s+(?:das|den|die)|only\s+(?:the|this)|(?:wenn|when|once|sobald|if)\s+(?:(?:alles|die|the|all|ci|tests?|es|it|you|du|everything|build|is|are|you're)\s+)+(?:grün|green|durch|fertig|done|passe?s?|passed|ready|through)(?!\p{L}))/u;

/** "die reihenfolge ist testen dann shippen" describes the steps. */
const DESCRIBES = /(?:^|\s)(?:reihenfolge|ablauf|schritte|prozess|workflow|order|steps|process)\s+(?:ist|sind|wäre|is|are)\s/;

/** "noch eine woche beta dann auf stable heben" waits first. */
const WAITS_FIRST = /(?:^|\s)(?:tage?n?|wochen?|wochenende|monate?|stunden?|days?|weeks?|weekend|months?|hours?)\s.*(?:dann|then)\s/;

/** Is every word of the order's own clause one an order is made of, and does
 *  nothing after it limit it? */
function isPlainOrder(before, after, rest) {
  const own = dropWaived(before).replace(/(?:^|\s)(?:1|2|3)\s/g, ' ').split(/(?:^|\s)(?:und|and|dann|then|danach|also|aber|but|sondern)(?=\s)/).pop();
  if (DESCRIBES.test(before) || WAITS_FIRST.test(before)) return false;
  const cut = after.search(/\s(?:und|and|dann|then|danach|aber|but|[—–-]+)(?!\p{L})/u);
  const tail = rest.slice(cut === -1 ? after.length : cut);
  if (LIMITS_IT.test(tail) && !SAFE_TAIL.test(tail)) return false;
  const clause = `${own} ${cut === -1 ? after : after.slice(0, cut)}`.replace(/\snicht\s+erst\s+(?:morgen|später|nachher)|\snot\s+(?:tomorrow|later)|\s(?:nicht|kein\p{L}*|not|no|ohne|without)\s+promot\p{L}*|\s(?:no|without)\s+(?=(?:need|asking|tests)\s)|\sohne\s+(?:\S+\s+)?zu\s+(?=testen|fragen|warten)/gu, ' ').replace(NAMED_WORK, ' ');
  return words(clause).every((w) => ORDER_WORDS.has(w.replace(/’/g, "'")) || /^#?v?\d[\w.-]*$/.test(w));
}

/** "fertig" orders a ship only as the whole message ("fertig!", "ok, bin
 *  fertig") — "mach das menü fertig", "bin gleich fertig" are ordinary talk. */
const DONE_ONLY = /^(?:(?:ok|okay|so|gut|passt|super|alles|das|ist|ich|bin|wir|sind|jetzt)[,.!]?\s+)*fertig[\s.!]*$/;
/** "release" is a noun far more often than an order: only a clause that ends
 *  on it, led by nothing but fillers or "und/dann" or a making verb. */
const RELEASE_ORDER = /(?:^\s*(?:(?:ok|okay|ja|yes|jetzt|now|bitte|please|dann|then|und|and|just|einfach)\s+)*|\s(?:und|and|then|dann)\s+(?:dann\s+|then\s+)?|(?:^|\s)(?:mach|mache|make|cut|do|create|erstell|erstelle)\s+(?:(?:bitte|mal|jetzt|nen|nen|ein|einen|n|den|das|a|the|new|neuen|neues)\s+)*)release(?:\s+(?:it|this|das|es|now|jetzt|bitte|please|mal|v?\d[\w.-]*|und\s.*|and\s.*|to\s.*|auf\s.*|nach\s.*))*\s*$/;
/** "der server soll die bilder ausliefern" tells what something else does. */
const SOMEONE_ELSE = /\b(?:soll|sollen|sollte|sollten|muss|müssen|wird|werden|kann|können)\b/;

/**
 * Does the prompt ORDER a ship, or only talk about one? Every keyword hit is
 * judged in its own clause; the last hit that is an order or a refusal decides
 * ("das kann rein, aber noch nicht shippen" → no; "noch nicht shippen, erst
 * den Bug fixen, dann ship" → yes). A wrong yes merges unasked and a wrong no
 * costs a word, so a doubt resolves to no.
 * @param {string} lower lower-cased prompt, code, quotes and pasted lines masked
 * @returns {''|'order'|'unclear'} `unclear`: it reads like an order but holds
 *   words the parser does not know
 */
function ordersShip(lower) {
  if (DONE_ONLY.test(lower.trim())) return 'order';
  let last = null;
  for (const re of SHIP_KEYWORDS) {
    for (const m of lower.matchAll(new RegExp(re.source, 'g'))) {
      const word = m[0];
      if (word === 'fertig') continue;
      const end = m.index + word.length;
      // A file, path or identifier ("./ship.js", "ship-flow") is no word.
      const lead = /(?:^|\s)(\/(?:devops:)?(?:do-)?|do-)$/.exec(lower.slice(0, m.index));
      if (!lead && /[\w/\\.-]$/.test(lower.slice(0, m.index))) continue;
      if (/^(?:[\\/]|[.-][\p{L}\p{N}_])/u.test(lower.slice(end))) continue;
      const rest = lower.slice(end);
      const { before, after, asked } = clauseAt(lower, m.index - (lead ? lead[1].length : 0), end);
      if (asked) continue;
      const refused = isRefused(before, after) || OPENS_REFUSED.test(dropWaived(before)) || isOnlyTalk(before, after, rest, lower.slice(0, m.index))
        || /^\s+(?:können|brauchst|sollst|sollen|darfst|dürfen|müssen|will|möchte)\s.*\snicht\s*$/.test(after);
      let order = !refused;
      if (order && word === 'release') order = RELEASE_ORDER.test(before + word + after);
      else if (order && /^(?:ausliefern|raushauen)$/.test(word)) order = !SOMEONE_ELSE.test(before.replace(/\b(?:wir|können)\s+(?:wir|können)\b/, '')) && OUT_ORDER.test(before);
      else if (order && word === 'ship' && DAS_SHIP.test(before) && /^\s+(?!(?:it|es|bitte|jetzt|mal|und|and|now|please)\b)/.test(after)) order = false;
      else if (order && /^(?:ab|merge|push|das)\s/.test(word)) order = DONE_AFTER.test(after) && !ELSEWHERE_AFTER.test(after);
      else if (order && lead && lead[1].startsWith('/')) order = SLASH_LEAD.test(before);
      else if (order && /^pr\s/.test(word) && PR_LEAD.test(before)) order = true;
      else if (order) {
        order = !NOUN_AFTER.test(after) && !LABEL_BEFORE.test(before)
          && (/^\s+(?:it|es)\b/.test(after) || !NOUN_BEFORE.test(before))
          && (!/^ship/.test(word) || ((SHIP_AFTER.test(after) || (SHIP_ONE_WORD.test(after) && SLASH_LEAD.test(before))) && (!SUBJECT_BEFORE.test(before) || DECIDED_AFTER.test(after))));
      }
      if (!order && !refused) continue;
      if (!last || m.index > last.at) last = { at: m.index, order: order && (isPlainOrder(before, after, rest) ? 'order' : 'unclear') };
    }
  }
  return (last && last.order) || '';
}

/** Ring channels, least to most stable. */
const CHANNELS = Object.freeze(['alpha', 'beta', 'stable']);

/** Verbs whose object may be a channel. */
const VERB = '(?:ship|shippen|shippe|promote|promoten|promotet|release|releasen|heben|bring|bringen)';
/** Verbs a German prompt puts AFTER the channel ("auf stable heben"). */
const TRAILING_VERB = '(?:heben|bringen|promoten|releasen|shippen)';
/** Prepositions before a channel. */
const PREP = '(?:to|into|auf|nach|bis|in|ins|zu|zum)';
const CH = '(alpha|beta|stable)';
/** What may follow a channel word: end, punctuation, a trailing verb or a
 *  filler — never a noun ("stable API", "beta tester"). */
const TAIL = `(?=\\s*$|\\s*[.,;:!)]|\\s+(?:${TRAILING_VERB}|and|und|then|dann|too|auch|please|bitte|jetzt|now|direkt|gleich|channel|kanal|v?\\d)\\b)`;

/** "promote stable", "release beta", "ship to stable", "ship it to beta",
 *  "promote auf stable" — the channel as the object of a verb (≤ 2 filler
 *  words between verb and preposition). */
const VERB_CHANNEL_RE = new RegExp(`\\b${VERB}\\b(?:\\s+(?:the|den|die|das|it|es|das\\s+ganze|v?\\d+(?:\\.\\d+){1,2}(?:-[0-9a-z.]+)?)){0,2}\\s+(?:${PREP}\\s+)?(?:the\\s+|den\\s+|dem\\s+)?(?:channel\\s+|kanal\\s+)?${CH}\\b${TAIL}`, 'g');
/** "auf stable heben", "nach beta promoten", "stable promoten". */
const CHANNEL_VERB_RE = new RegExp(`(?:^|\\s)(?:${PREP}\\s+)?${CH}\\s+${TRAILING_VERB}\\b`, 'g');
/** "ship, dann direkt nach stable" — only inside a prompt that orders a ship. */
const PREP_CHANNEL_RE = new RegExp(`\\b${PREP}\\s+(?:the\\s+|den\\s+)?${CH}\\b${TAIL}`, 'g');

/** A bare promotion order with no channel: "promote", "promote it", "jetzt promoten". */
const BARE_PROMOTE_RE = /^(?:(?:bitte|please|jetzt|now|dann|und)\s+)*(?:promote|promoten|promotion)(?:\s+(?:it|das|now|jetzt|bitte|please|v?\d+\.\d+\.\d+))*\s*[.!]*$/;

/** Is the prompt a question (a status request, never an order)? */
function isQuestion(trimmed) {
  return /[?？]\s*$/.test(trimmed);
}

/** A negation right after the channel mention: "auf stable heben — lieber
 *  nicht", "ship to stable, not yet", "promote stable, doch nicht". */
const TRAILING_NEGATION = /^[\s,—–-]*(?:(?:lieber|doch|besser|bitte|noch|aber|but|oh|well|ach|hmm|—|–|-)\s+)*(?:nicht|not|no|nein|never|nie|nope)\b(?!\s+(?:(?:auf|nach|to|into|in)\s+)?(?:alpha|beta|stable)\b)/;

/**
 * Is the channel mention at [start, end) negated? A negation in the last
 * NEGATION_WINDOW words of its clause before it ("ship, aber nicht auf
 * stable", "don't promote to stable", "ship it, not to stable", "ohne
 * promote auf stable"), or right after it ("stable promoten, lieber nicht").
 * A clause ends at , ; : . ! and newlines — "don't wait, ship to stable" is
 * not negated. Stable tags are irreversible: a doubt resolves to alpha.
 */
function isNegated(text, start, end) {
  const before = text.slice(0, start).split(/[,;:.!\n]/).pop();
  if (words(before).slice(-NEGATION_WINDOW).some((w) => NEGATION_TOKEN.test(w))) return true;
  return TRAILING_NEGATION.test(text.slice(end));
}

/**
 * Highest channel among the matches of `regexes` in `text` (group 1), or
 * null, and whether another one is `unclear`. A negated mention vetoes its channel for the whole prompt — "ship,
 * aber nicht auf stable" must never reach stable through a second mention.
 */
function highestChannel(text, ...regexes) {
  const named = new Set();
  const vetoed = new Set();
  let unclear = false;
  for (const re of regexes) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const at = m.index + m[0].search(new RegExp(`\\b${m[1]}\\b`));
      const end = m.index + m[0].length;
      // The part of the match before the channel counts as "before" too:
      // "don't promote to stable" starts the match at "promote".
      const { before, after, asked } = clauseAt(text, m.index + m[0].search(/\S/), end);
      if (isNegated(text, m.index, end) || isNegated(text, at, end)) vetoed.add(m[1]);
      else if (asked || isOnlyTalk(before, after, text.slice(end), text.slice(0, m.index))) continue;
      else if (OPENS_REFUSED.test(dropWaived(before)) || /\s(?:nicht|not|don[’']?t|nie|never)\s*$/.test(after)) vetoed.add(m[1]);
      else if (isPlainOrder(before, after, text.slice(end))) named.add(m[1]);
      else unclear = true;
    }
  }
  let best = -1;
  for (const ch of named) {
    if (vetoed.has(ch)) continue;
    best = Math.max(best, CHANNELS.indexOf(ch));
  }
  return { channel: best === -1 ? null : CHANNELS[best], unclear };
}

/** The channel named in slash arguments ("promote stable", "beta --keep");
 *  a negated one ("/do-ship not stable", "/promote nicht stable") is none. */
function channelFromArgs(args) {
  const toks = String(args || '').toLowerCase().split(/[\s,]+/).filter(Boolean);
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i].replace(/^--?(?:channel=|to=)?/, '');
    if (!CHANNELS.includes(t)) continue;
    const prev = toks.slice(Math.max(0, i - 2), i).map((w) => w.replace(/[^\p{L}’']/gu, ''));
    if (prev.some((w) => NEGATION_TOKEN.test(w))) return null;
    return t;
  }
  return null;
}

/** Fenced code and inline code spans removed — a `/promote` quoted in code is
 *  a mention, not an order. */
function stripCode(text) {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/~~~[\s\S]*?~~~/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

/**
 * Classify a user prompt: is it a ship order, a promotion, and which channel?
 *
 *   - `ship`    — the prompt orders a do-ship run (ship keyword, `/do-ship`,
 *                 or any promotion request below). Same gates as before:
 *                 slash forms always, keywords only in a short non-question.
 *   - `promote` — a channel above alpha is named, or a bare "promote" /
 *                 `/promote` / `/do-ship promote` asks for a promotion.
 *   - `channel` — 'alpha' | 'beta' | 'stable' when named (the highest one
 *                 when several are: "beta und dann stable" → stable), else
 *                 null (= alpha, the default).
 *
 *   - `hint`    — only when `ship` is false: the prompt may order a ship, in
 *                 words the parser does not know; the model decides.
 *
 * @param {string} prompt the user's prompt as submitted
 * @returns {{ ship: boolean, promote: boolean, channel: string|null, hint?: true }}
 */
function classify(prompt) {
  const none = { ship: false, promote: false, channel: null };
  const hint = { ...none, hint: true };
  // Harness reminders and pasted blocks are not the user's order.
  const raw = foldUmlauts(ownWords(String(prompt || '')));
  const trimmed = raw.trim();
  if (!trimmed) return none;
  const lower = trimmed.toLowerCase();

  // Slash forms — no length limit, a trailing "?" is still an order.
  const slashShip = SHIP_SLASH.test(raw);
  if (slashShip) {
    const args = raw.replace(SHIP_SLASH, '');
    const channel = channelFromArgs(args);
    const promoteWord = /(^|\s)promote\b/i.test(args);
    const promote = promoteWord || channel === 'beta' || channel === 'stable';
    return { ship: true, promote, channel };
  }
  // `/promote` at the very start is an order like `/do-ship`; mid-prompt it
  // obeys the keyword gates below (short, no question), so a long prompt that
  // talks ABOUT the old command ("the /promote button in the card …") stays
  // silent.
  const promoteSlash = PROMOTE_SLASH.exec(stripCode(raw));
  if (promoteSlash && /^\s*\/(?:devops:)?promote\b/i.test(raw)) {
    return { ship: true, promote: true, channel: channelFromArgs(promoteSlash[2]) };
  }

  if (isQuestion(trimmed)) return none;
  if (trimmed.length > KEYWORD_MAX_CHARS) return none;

  if (promoteSlash) {
    // "bitte nicht /promote stable ausführen", "wieso hast du /promote stable gemacht".
    const text = stripCode(raw).toLowerCase();
    const at = text.search(PROMOTE_SLASH);
    const end = text.indexOf('promote', at) + 'promote'.length;
    const { before, after, asked } = clauseAt(text, at + (/^\//.test(text.slice(at)) ? 0 : 1), end);
    if (asked || isRefused(before, after) || isNegated(text, at, end) || OPENS_REFUSED.test(dropWaived(before))
      || /\s(?:nicht|not|don[’']?t|nie|never)(?:\s+(?:ausführen|machen|run))?\s*$/.test(after)
      || isOnlyTalk(before, after, text.slice(end), text.slice(0, at))) return none;
    const lead = before.split(/\s(?:und|and|dann|then)\s/).pop();
    if (!SLASH_LEAD.test(lead) || !isPlainOrder(before, after, text.slice(end))) return hint;
    return { ship: true, promote: true, channel: channelFromArgs(promoteSlash[2]) };
  }

  const verdict = ordersShip(maskNonProse(trimmed).toLowerCase());
  const keywordShip = verdict === 'order';
  const { channel, unclear } = keywordShip
    ? highestChannel(lower, VERB_CHANNEL_RE, CHANNEL_VERB_RE, PREP_CHANNEL_RE)
    : highestChannel(lower, VERB_CHANNEL_RE, CHANNEL_VERB_RE);
  const aboveAlpha = channel === 'beta' || channel === 'stable';
  if (aboveAlpha) return { ship: true, promote: true, channel };
  if (BARE_PROMOTE_RE.test(lower)) return { ship: true, promote: true, channel: null };
  if (keywordShip) return { ship: true, promote: false, channel };
  return verdict || unclear ? hint : none;
}

/** A semver ("0.170.2", "v0.171.0", "1.0.0-rc.1"); group 1 = bare version. */
const SEMVER_CORE = 'v?(\\d+\\.\\d+\\.\\d+(?:-[0-9a-z.]+)?)';
/** The version right AFTER the promotion phrase: "promote 0.170.2",
 *  "promote stable 0.170.2", "stable v0.170.2", "/do-ship stable 0.170.2",
 *  "/promote 0.170.2", "promote version 0.170.2". */
const VERSION_AFTER_RE = new RegExp(`(?:\\b${VERB}|\\b(?:beta|stable)|\\/(?:devops:)?(?:do-)?ship|\\/(?:devops:)?promote)\\s+(?:(?:version|die|the|den)\\s+)?${SEMVER_CORE}(?=$|[\\s,.;:!)])`, 'i');
/** The version right BEFORE the channel: "0.170.2 auf stable",
 *  "v0.171.0 to stable", "0.170.2 stable". */
const VERSION_BEFORE_RE = new RegExp(`(?:^|[\\s(])${SEMVER_CORE}\\s+(?:${PREP}\\s+)?(?:beta|stable)\\b`, 'i');

/**
 * The version a promotion names — only a semver ADJACENT to the promotion
 * phrase (the verb, the channel word, the slash command). A version
 * elsewhere in the prompt is context, not the target: "promote stable,
 * fixes 0.170.2 regression" names none (= the latest alpha / just-shipped).
 */
function promotionVersion(prompt) {
  const text = stripCode(String(prompt || ''));
  const m = VERSION_AFTER_RE.exec(text) || VERSION_BEFORE_RE.exec(text);
  return m ? m[1] : null;
}

/**
 * Classify a user prompt (see `classify`) and, for a promotion, the version
 * it names (`version`: bare semver without "v", else null = the latest alpha).
 * A named version makes the run promotion-only: do-ship promotes exactly
 * that version and never ships new work first (a stale card button must not
 * ship later edits).
 *
 * @param {string} prompt the user's prompt as submitted
 * @returns {{ ship: boolean, promote: boolean, channel: string|null, version: string|null }}
 */
function parseShipRequest(prompt) {
  const r = classify(prompt);
  return { ...r, version: r.promote ? promotionVersion(prompt) : null };
}

/**
 * The rights of a colleague's note (Claude Projects, d-trust "alpha"): a coordinator
 * note may order a ship to alpha, never a promotion to beta or stable — that needs
 * the person's own message (origin `person` or `typed`, lib/project-thread.js).
 * "ship stable" keeps its ship half (the unshipped work goes to alpha, the first
 * step of a promotion anyway); a bare "promote" or a named version is only a promotion
 * and becomes no order at all.
 *
 * @param {{ ship: boolean, promote: boolean, channel: string|null, version?: string|null }} request parseShipRequest's result
 * @returns {{ request: object, refused: null|{ channel: string|null, version: string|null } }}
 */
function limitToAlpha(request) {
  if (!request || !request.promote) return { request, refused: null };
  const keepsShip = (request.channel === 'beta' || request.channel === 'stable') && !request.version;
  return {
    request: { ship: keepsShip, promote: false, channel: keepsShip ? 'alpha' : null, version: null },
    refused: { channel: request.channel || null, version: request.version || null },
  };
}

/**
 * True when the prompt asks for a ship — a slash invocation, one of the
 * direct keywords, or a promotion (a promotion is a do-ship run now). Pure,
 * no session state.
 *
 * @param {string} prompt the user's prompt as submitted
 * @returns {boolean}
 */
function isShipIntent(prompt) {
  return parseShipRequest(prompt).ship;
}

/**
 * Work first, ship last: "<work>, dann ship" / "<work> and then ship". The
 * ship is still asked for, but only after the named work — a red card's Fix
 * button ends this way (2026-10-25), and so does the user's own style
 * ("fix den error und dann ship"). Plain "ship", "ship it" and an "und dann
 * ship" with nothing before it are not deferred.
 */
const DEFERRED_SHIP_RE = /\S.*?(?:,|\s)\s*(?:und\s+|and\s+)?(?:dann|danach|anschlie(?:ß|ss)end|then|afterwards)\s+(?:erneut\s+|nochmal\s+)?(?:ship|shippen)(?:\s+(?:it|again|es))?\s*[.!]*\s*$/i;
const BARE_THEN_SHIP_RE = /^\s*(?:(?:ok|okay|ja|yes|gut|passt|super|alles\s+(?:klar|gut)|kein\s+problem|no\s+problem)[,.!]?\s+)*(?:und\s+|and\s+)?(?:dann|danach|then)\s/i;

/**
 * True when the prompt asks to ship only AFTER other work it names.
 *
 * @param {string} prompt
 * @returns {boolean}
 */
function isDeferredShip(prompt) {
  const raw = foldUmlauts(ownWords(String(prompt || '')));
  if (!isShipIntent(raw) || parseShipRequest(raw).promote) return false;
  if (BARE_THEN_SHIP_RE.test(raw)) return false;
  return DEFERRED_SHIP_RE.test(raw.trim());
}

module.exports = {
  SHIP_SLASH, PROMOTE_SLASH, SHIP_KEYWORDS, KEYWORD_MAX_CHARS, CHANNELS,
  isShipIntent, isDeferredShip, parseShipRequest, limitToAlpha,
};
