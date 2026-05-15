/**
 * Gmail Rescue — finds important emails buried in Spam, Promotions, Updates,
 * and Social, then moves them to your Primary inbox and alerts you.
 *
 * Setup:
 *   1. Go to https://script.google.com and create a new project
 *   2. Paste this entire file in as Code.gs
 *   3. Fill in the CONFIG block below
 *   4. Run `setup()` once (authorize when prompted)
 *   5. Run `installTrigger()` once to schedule it every 5 minutes
 *   6. Done — it'll run automatically forever
 *
 * To stop: run `uninstallTrigger()`
 * To test without sending alerts: set CONFIG.dryRun = true
 */

// ============================================================================
// CONFIG — edit this section
// ============================================================================
const CONFIG = {
  // ---- Your Claude API key (get one at https://console.anthropic.com) ----
  claudeApiKey: "sk-ant-PASTE-YOUR-KEY-HERE",

  // ---- Alert channels ----
  discordWebhookUrl: "https://discord.com/api/webhooks/PASTE-YOUR-WEBHOOK-HERE",
  slackWebhookUrl: "", // leave blank for now; fill in later if you want
  secondaryEmail: "your-other-email@example.com",

  // ---- Behavior ----
  dryRun: false, // true = log only, don't move/alert
  intervalMinutes: 5, // how often the trigger fires. Valid: 1, 5, 10, 15, 30, 60 (or any multiple of 60 up to 1440)
  initialLookbackDays: 30, // first-run scan window
  incrementalLookbackHours: 2, // safety overlap on incremental runs (should be > intervalMinutes/60)
  rescuedLabel: "🚨 Rescued", // label applied to rescued messages
  alertEmailPrefix: "[RESCUED]", // subject prefix on the copy sent to secondaryEmail

  // ---- Stage 1: rule-based pre-filter ----
  // Any message hitting one of these is sent to Claude for confirmation.
  // Edit freely — add companies you applied to, recruiters you know, etc.
  importantKeywords: [
    // Job interview signals
    "interview",
    "code challenge",
    "coding challenge",
    "coding test",
    "technical screen",
    "phone screen",
    "onsite",
    "on-site",
    "on site",
    "take home",
    "take-home",
    "assessment",
    "hackerrank",
    "codesignal",
    "karat",
    "coderpad",
    "codility",
    "next steps",
    "next round",
    "final round",
    "offer letter",
    "offer of employment",
    "we would like to",
    "we'd like to invite",
    "invitation to interview",
    "recruiter",
    "talent acquisition",
    "hiring manager",
    "application status",
    // Account / security signals
    "verification code",
    "verify your",
    "two-factor",
    "2fa",
    "password reset",
    "security alert",
    "unusual sign-in",
    "unusual sign in",
    // Time-sensitive personal
    "urgent",
    "time sensitive",
    "time-sensitive",
    "action required",
    "response required",
    "rsvp",
  ],

  importantSenderDomains: [
    // Add companies you've applied to or recruiters who reach out
    // e.g. 'lever.co', 'greenhouse.io', 'ashbyhq.com', 'workday.com',
    //      'specific-company-you-applied-to.com'
    "lever.co",
    "greenhouse.io",
    "ashbyhq.com",
    "wellfound.com",
    "linkedin.com",
    "hire.withgoogle.com",
    "myworkday.com",
    "hackerrank.com",
    "codesignal.com",
    "karat.com",
    "coderpad.io",
  ],

  importantSenderAddresses: [
    // Add specific email addresses of people you definitely want to hear from
    // e.g. 'jane.recruiter@acmecorp.com'
  ],

  // Folders to scan
  scanLabels: [
    "spam",
    "category_promotions",
    "category_updates",
    "category_social",
  ],
};

// ============================================================================
// Don't edit below this line unless you want to change behavior
// ============================================================================

const STATE_PROCESSED_IDS = "processed_message_ids";
const STATE_LAST_RUN = "last_run_timestamp";
const STATE_FIRST_RUN_DONE = "first_run_complete";

// ---------- Entry points ----------

/**
 * Run this ONCE manually after pasting the script. It authorizes scopes,
 * creates the rescue label, and does the initial 30-day scan.
 */
function setup() {
  log("Setup starting...");
  validateConfig();
  ensureLabel(CONFIG.rescuedLabel);
  log("Setup complete. Now run installTrigger() to schedule it.");
}

/**
 * Install the recurring trigger using CONFIG.intervalMinutes. Run once.
 * If you change intervalMinutes later, just run this again — it replaces the old trigger.
 */
function installTrigger() {
  uninstallTrigger();

  const mins = CONFIG.intervalMinutes;
  let builder = ScriptApp.newTrigger("run").timeBased();

  // Apps Script restrictions:
  //   everyMinutes() accepts only 1, 5, 10, 15, 30
  //   everyHours() accepts 1, 2, 4, 6, 8, 12
  if ([1, 5, 10, 15, 30].includes(mins)) {
    builder = builder.everyMinutes(mins);
  } else if (mins % 60 === 0 && [1, 2, 4, 6, 8, 12].includes(mins / 60)) {
    builder = builder.everyHours(mins / 60);
  } else {
    throw new Error(
      `CONFIG.intervalMinutes=${mins} is not a valid Apps Script interval. ` +
        `Use one of: 1, 5, 10, 15, 30, 60, 120, 240, 360, 480, 720.`,
    );
  }

  builder.create();
  log(`Trigger installed: will run every ${mins} minute(s).`);
}

/**
 * Remove the trigger. Run if you want to stop the script.
 */
function uninstallTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach((t) => {
    if (t.getHandlerFunction() === "run") ScriptApp.deleteTrigger(t);
  });
  log("Triggers removed.");
}

/**
 * Main entry point — called by the trigger every 5 minutes.
 */
function run() {
  try {
    validateConfig();
    ensureLabel(CONFIG.rescuedLabel);

    const props = PropertiesService.getScriptProperties();
    const firstRunDone = props.getProperty(STATE_FIRST_RUN_DONE) === "true";

    // Lookback auto-scales: at least 2x the interval, minimum the configured floor.
    // This guarantees we always catch messages that arrived between runs even if
    // a run is skipped or delayed.
    const intervalHours = CONFIG.intervalMinutes / 60;
    const incrementalDays =
      Math.max(CONFIG.incrementalLookbackHours, intervalHours * 2) / 24;

    const lookbackDays = firstRunDone
      ? incrementalDays
      : CONFIG.initialLookbackDays;

    log(
      `Run starting (${firstRunDone ? "incremental" : "INITIAL 30-day scan"}, lookback=${lookbackDays.toFixed(2)}d)`,
    );

    const messages = findCandidateMessages(lookbackDays);
    log(`Found ${messages.length} candidate messages in scanned folders.`);

    const processed = loadProcessedIds();
    let stage1Pass = 0,
      stage2Important = 0,
      rescued = 0;

    for (const msg of messages) {
      const id = msg.getId();
      if (processed.has(id)) continue;

      // Stage 1 — rule filter
      const stage1 = stage1Check(msg);
      if (!stage1.passed) {
        processed.add(id);
        continue;
      }
      stage1Pass++;

      // Stage 2 — LLM classification
      const stage2 = stage2Classify(msg, stage1.reasons);
      processed.add(id);

      if (!stage2.important) continue;
      stage2Important++;

      // Rescue it
      if (!CONFIG.dryRun) {
        rescueMessage(msg, stage2);
      } else {
        log(
          `[DRY RUN] Would rescue: "${msg.getSubject()}" from ${msg.getFrom()} (${stage2.urgency})`,
        );
      }
      rescued++;
    }

    saveProcessedIds(processed);
    props.setProperty(STATE_LAST_RUN, new Date().toISOString());
    if (!firstRunDone) props.setProperty(STATE_FIRST_RUN_DONE, "true");

    log(
      `Done. Stage1 passed: ${stage1Pass}, Stage2 important: ${stage2Important}, Rescued: ${rescued}`,
    );
  } catch (err) {
    log(`ERROR in run(): ${err.message}\n${err.stack}`);
    // Notify yourself if the script itself breaks
    try {
      MailApp.sendEmail(
        CONFIG.secondaryEmail,
        "[Gmail Rescue] Script error",
        `The Gmail rescue script hit an error:\n\n${err.message}\n\n${err.stack}`,
      );
    } catch (_) {}
  }
}

// ---------- Candidate discovery ----------

function findCandidateMessages(lookbackDays) {
  const seenIds = new Set();
  const out = [];
  const afterStr = `${Math.max(1, Math.ceil(lookbackDays))}d`;

  for (const label of CONFIG.scanLabels) {
    const query = `in:${label} newer_than:${afterStr}`;
    const threads = GmailApp.search(query, 0, 250);
    for (const t of threads) {
      for (const m of t.getMessages()) {
        const id = m.getId();
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        out.push(m);
      }
    }
  }
  return out;
}

// ---------- Stage 1: rules ----------

function stage1Check(msg) {
  const reasons = [];
  const from = (msg.getFrom() || "").toLowerCase();
  const subject = (msg.getSubject() || "").toLowerCase();
  const body = (msg.getPlainBody() || "").toLowerCase().slice(0, 4000);
  const text = `${subject}\n${body}`;

  // Sender address match
  for (const addr of CONFIG.importantSenderAddresses) {
    if (from.includes(addr.toLowerCase())) {
      reasons.push(`sender address match: ${addr}`);
    }
  }

  // Sender domain match
  for (const dom of CONFIG.importantSenderDomains) {
    if (from.includes(dom.toLowerCase())) {
      reasons.push(`sender domain match: ${dom}`);
    }
  }

  // Keyword match
  const kwHits = [];
  for (const kw of CONFIG.importantKeywords) {
    if (text.includes(kw.toLowerCase())) kwHits.push(kw);
    if (kwHits.length >= 5) break;
  }
  if (kwHits.length > 0) reasons.push(`keywords: ${kwHits.join(", ")}`);

  // Calendar invite attached
  const attachments = msg.getAttachments({ includeInlineImages: false });
  for (const a of attachments) {
    const type = a.getContentType();
    if (type && type.includes("text/calendar")) {
      reasons.push("calendar invite attached");
      break;
    }
  }

  return { passed: reasons.length > 0, reasons };
}

// ---------- Stage 2: Claude classification ----------

function stage2Classify(msg, stage1Reasons) {
  const subject = msg.getSubject() || "";
  const from = msg.getFrom() || "";
  const bodySnippet = (msg.getPlainBody() || "").slice(0, 1500);

  const prompt = `You classify emails. The user is actively job-hunting and worried their Gmail filters are burying important messages — especially job interview communications (code challenges, recruiter outreach, scheduling), account security, and personal correspondence.

EMAIL:
From: ${from}
Subject: ${subject}
Body (truncated):
${bodySnippet}

Pre-filter flagged it for: ${stage1Reasons.join("; ")}

Decide if this is genuinely important and time-sensitive for the user (i.e. something they would be upset to miss for hours). Marketing, newsletters, promotional content from job boards, automated digest emails, and generic "we received your application" auto-replies are NOT important. A real recruiter or hiring manager reaching out, an interview invitation, a code challenge link, an offer, a 2FA code, or urgent personal correspondence IS important.

Respond with ONLY a JSON object, no other text:
{"important": true|false, "category": "interview"|"security"|"personal"|"other", "urgency": "high"|"medium"|"low", "reason": "one short sentence"}`;

  const payload = {
    model: "claude-haiku-4-5-20251001",
    max_tokens: 200,
    messages: [{ role: "user", content: prompt }],
  };

  const resp = UrlFetchApp.fetch("https://api.anthropic.com/v1/messages", {
    method: "post",
    contentType: "application/json",
    headers: {
      "x-api-key": CONFIG.claudeApiKey,
      "anthropic-version": "2023-06-01",
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });

  const code = resp.getResponseCode();
  const text = resp.getContentText();
  if (code !== 200) {
    log(`Claude API error ${code}: ${text.slice(0, 300)}`);
    return {
      important: false,
      category: "error",
      urgency: "low",
      reason: "api error",
    };
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    log(`Bad JSON envelope from Claude: ${text.slice(0, 300)}`);
    return {
      important: false,
      category: "error",
      urgency: "low",
      reason: "parse error",
    };
  }

  const content = (data.content || [])
    .map((c) => c.text || "")
    .join("")
    .trim();
  // Strip markdown fences if present
  const cleaned = content
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();

  try {
    const parsed = JSON.parse(cleaned);
    return {
      important: !!parsed.important,
      category: parsed.category || "other",
      urgency: parsed.urgency || "medium",
      reason: parsed.reason || "",
    };
  } catch (e) {
    log(`Could not parse Claude output as JSON: ${cleaned.slice(0, 300)}`);
    return {
      important: false,
      category: "error",
      urgency: "low",
      reason: "parse error",
    };
  }
}

// ---------- Rescue actions ----------

function rescueMessage(msg, classification) {
  const thread = msg.getThread();
  const subject = msg.getSubject() || "(no subject)";
  const from = msg.getFrom() || "(unknown)";
  const snippet = (msg.getPlainBody() || "")
    .slice(0, 300)
    .replace(/\s+/g, " ")
    .trim();
  const gmailLink = `https://mail.google.com/mail/u/0/#inbox/${thread.getId()}`;

  // 1. Apply label
  const label = ensureLabel(CONFIG.rescuedLabel);
  thread.addLabel(label);

  // 2. Move to inbox, unspam, mark important, star
  thread.moveToInbox();
  if (msg.isInSpam()) {
    // moveToInbox handles spam-removal on threads, but be defensive
    try {
      thread.markImportant();
    } catch (_) {}
  }
  try {
    msg.star();
  } catch (_) {}
  try {
    thread.markImportant();
  } catch (_) {}

  // 3. Discord
  if (
    CONFIG.discordWebhookUrl &&
    CONFIG.discordWebhookUrl.startsWith("https://")
  ) {
    postDiscord({ from, subject, snippet, classification, gmailLink });
  }

  // 4. Slack (optional)
  if (CONFIG.slackWebhookUrl && CONFIG.slackWebhookUrl.startsWith("https://")) {
    postSlack({ from, subject, snippet, classification, gmailLink });
  }

  // 5. Secondary email
  if (CONFIG.secondaryEmail && CONFIG.secondaryEmail.includes("@")) {
    const urgencyTag =
      classification.urgency === "high"
        ? "🚨"
        : classification.urgency === "medium"
          ? "⚠️"
          : "ℹ️";
    MailApp.sendEmail({
      to: CONFIG.secondaryEmail,
      subject: `${CONFIG.alertEmailPrefix} ${urgencyTag} ${subject}`,
      body: [
        `An important email was rescued from your spam/promotions/etc.`,
        ``,
        `From: ${from}`,
        `Subject: ${subject}`,
        `Category: ${classification.category}`,
        `Urgency: ${classification.urgency}`,
        `Why: ${classification.reason}`,
        ``,
        `Open in Gmail: ${gmailLink}`,
        ``,
        `--- Snippet ---`,
        snippet,
      ].join("\n"),
    });
  }

  log(
    `Rescued: "${subject}" from ${from} [${classification.urgency}/${classification.category}]`,
  );
}

function postDiscord({ from, subject, snippet, classification, gmailLink }) {
  const color =
    classification.urgency === "high"
      ? 15158332 // red
      : classification.urgency === "medium"
        ? 15844367 // gold
        : 3447003; // blue

  const payload = {
    username: "Gmail Rescue",
    embeds: [
      {
        title: subject.slice(0, 256),
        url: gmailLink,
        description: snippet.slice(0, 400),
        color,
        fields: [
          { name: "From", value: from.slice(0, 1024), inline: false },
          { name: "Urgency", value: classification.urgency, inline: true },
          { name: "Category", value: classification.category, inline: true },
          {
            name: "Why",
            value: classification.reason.slice(0, 1024),
            inline: false,
          },
        ],
        footer: { text: "Click title to open in Gmail" },
        timestamp: new Date().toISOString(),
      },
    ],
  };

  const resp = UrlFetchApp.fetch(CONFIG.discordWebhookUrl, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });
  if (resp.getResponseCode() >= 300) {
    log(
      `Discord error ${resp.getResponseCode()}: ${resp.getContentText().slice(0, 200)}`,
    );
  }
}

function postSlack({ from, subject, snippet, classification, gmailLink }) {
  const emoji =
    classification.urgency === "high"
      ? ":rotating_light:"
      : classification.urgency === "medium"
        ? ":warning:"
        : ":information_source:";
  const payload = {
    text: `${emoji} *Rescued email* — <${gmailLink}|${subject}>`,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `${emoji} *<${gmailLink}|${subject}>*\n*From:* ${from}`,
        },
      },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*Urgency:*\n${classification.urgency}` },
          { type: "mrkdwn", text: `*Category:*\n${classification.category}` },
        ],
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: `_${classification.reason}_` },
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: snippet.slice(0, 500) },
      },
    ],
  };
  const resp = UrlFetchApp.fetch(CONFIG.slackWebhookUrl, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });
  if (resp.getResponseCode() >= 300) {
    log(
      `Slack error ${resp.getResponseCode()}: ${resp.getContentText().slice(0, 200)}`,
    );
  }
}

// ---------- State management ----------

function loadProcessedIds() {
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty(STATE_PROCESSED_IDS);
  if (!raw) return new Set();
  try {
    return new Set(JSON.parse(raw));
  } catch (e) {
    return new Set();
  }
}

function saveProcessedIds(set) {
  // Prune: keep at most last 5000 ids (well under 9KB property limit)
  let arr = Array.from(set);
  if (arr.length > 5000) arr = arr.slice(-5000);
  PropertiesService.getScriptProperties().setProperty(
    STATE_PROCESSED_IDS,
    JSON.stringify(arr),
  );
}

// ---------- Helpers ----------

function ensureLabel(name) {
  let label = GmailApp.getUserLabelByName(name);
  if (!label) label = GmailApp.createLabel(name);
  return label;
}

function validateConfig() {
  if (!CONFIG.claudeApiKey || CONFIG.claudeApiKey.includes("PASTE")) {
    throw new Error(
      "CONFIG.claudeApiKey is not set. Get one at https://console.anthropic.com",
    );
  }
  if (!CONFIG.discordWebhookUrl || CONFIG.discordWebhookUrl.includes("PASTE")) {
    throw new Error("CONFIG.discordWebhookUrl is not set.");
  }
  if (
    !CONFIG.secondaryEmail ||
    !CONFIG.secondaryEmail.includes("@") ||
    CONFIG.secondaryEmail.includes("example.com")
  ) {
    throw new Error("CONFIG.secondaryEmail is not set to a real address.");
  }
}

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

// ---------- Manual test helpers ----------

/**
 * Run this to send a test alert to all configured channels without
 * actually scanning any mail. Useful for verifying Discord / email work.
 */
function testAlerts() {
  validateConfig();
  const fakeMsg = {
    getSubject: () =>
      "TEST — Code challenge for Acme Corp Senior Engineer role",
    getFrom: () => "Jane Recruiter <jane@acmecorp.com>",
    getPlainBody: () =>
      "Hi! We were impressed by your application and would like to invite you to complete a HackerRank coding challenge. Please complete it within 5 days. Link inside.",
    getThread: () => ({
      getId: () => "test-thread-id",
      addLabel: () => {},
      moveToInbox: () => {},
      markImportant: () => {},
    }),
    star: () => {},
    isInSpam: () => false,
  };
  const classification = {
    important: true,
    category: "interview",
    urgency: "high",
    reason:
      "Recruiter inviting candidate to a time-sensitive coding challenge.",
  };
  // Skip the gmail mutations (fakeMsg.getThread is a stub)
  const subject = fakeMsg.getSubject();
  const from = fakeMsg.getFrom();
  const snippet = fakeMsg.getPlainBody().slice(0, 300);
  const gmailLink = "https://mail.google.com/mail/u/0/#inbox";

  if (CONFIG.discordWebhookUrl.startsWith("https://")) {
    postDiscord({ from, subject, snippet, classification, gmailLink });
  }
  if (CONFIG.slackWebhookUrl.startsWith("https://")) {
    postSlack({ from, subject, snippet, classification, gmailLink });
  }
  if (CONFIG.secondaryEmail.includes("@")) {
    MailApp.sendEmail({
      to: CONFIG.secondaryEmail,
      subject: `${CONFIG.alertEmailPrefix} 🚨 ${subject}`,
      body: `This is a test alert.\n\nFrom: ${from}\nSubject: ${subject}\n\nIf you got this, your config works.`,
    });
  }
  log("Test alerts sent.");
}

/**
 * Reset state — forces a fresh 30-day scan on the next run.
 */
function resetState() {
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty(STATE_PROCESSED_IDS);
  props.deleteProperty(STATE_FIRST_RUN_DONE);
  props.deleteProperty(STATE_LAST_RUN);
  log("State reset. Next run will be a full 30-day scan.");
}
