"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  createEnvironment,
  DEFAULT_CONFIG,
  EXAMPLE_WORK_CONFIG,
  SELECTED_PREF,
  MAIL_FLAGS,
} = require("./helpers/native-harness.cjs");

const TARGET_RULE_URI = "imap://user%40gmail.com@imap.gmail.com/example-work";

// Values returned from the Thunderbird side of an Experiment cross a realm
// boundary and are cloned by the WebExtension schema in production.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function startEnvironment(options = {}) {
  const env = createEnvironment(options);
  env.start();
  return env;
}

function managerEnvironment(options = {}) {
  const env = startEnvironment(options);
  env.manager.init();
  const alertCalls = [];
  const soundCalls = [];
  env.manager._fillAlertInfo = (folder, keys, numNewMessages) => {
    alertCalls.push({
      uri: folder.URI,
      keys: Array.from(keys),
      numNewMessages,
    });
  };
  env.manager.playSound = branch => {
    soundCalls.push(branch._prefix);
  };
  return { env, alertCalls, soundCalls };
}

test("preset selects the exact folder, exposes account identity, and seeds the real service", () => {
  const env = createEnvironment({
    config: EXAMPLE_WORK_CONFIG,
    prefs: { "mail.notification.count.inbox_only": true },
  });

  const state = plain(env.addon.getState());
  assert.deepEqual(state.selected, [env.target.URI]);
  assert.equal(state.accounts.length, 1);
  const [account] = state.accounts;
  assert.equal(account.key, "account1");
  assert.equal(account.name, "Fixture Gmail");
  assert.equal(account.type, "imap");
  assert.equal(account.hostname, "imap.gmail.com");
  assert.equal(account.identity, "user@gmail.com");

  const folders = account.folders;
  assert.deepEqual(
    folders.map(folder => [folder.path, folder.depth]),
    [
      ["/INBOX", 0],
      ["/example-work", 0],
      ["/example-work/sub", 1],
      ["/Other", 0],
    ]
  );
  assert.ok(!folders.some(folder => folder.path.includes("Archives")));
  assert.ok(!folders.some(folder => folder.path.includes("Virtual")));

  env.start();
  assert.equal(env.service.messageCount, 2);
  // Selecting a parent folder never selects or counts its child folders.
  assert.equal(env.subfolder.getNumUnread(false), 4);
  assert.equal(env.service.confirmShouldCount(env.target), true);
  assert.equal(env.service.confirmShouldCount(env.inbox), false);
  assert.equal(env.service.confirmShouldCount(env.subfolder), false);
  assert.equal(env.service.confirmShouldCount(env.other), false);
  assert.equal(env.service.confirmShouldCount(env.special), false);
  assert.equal(env.service.confirmShouldCount(env.virtual), false);

  for (const wrongURI of [
    `${env.target.URI}/child`,
    `${env.target.URI}-old`,
    env.target.URI.replace("example-work", "Example-Work"),
    env.target.URI.replace("imap.gmail.com", "imap.example.com"),
    env.target.URI.replace(/^imap:/, "mailbox:"),
  ]) {
    assert.equal(
      env.service.confirmShouldCount({ ...env.target, URI: wrongURI }),
      false,
      wrongURI
    );
  }

  env.observeCount();
  assert.deepEqual(env.published, [2]);
});

test("generic/default build starts with an explicit empty selection", () => {
  const env = createEnvironment({ config: DEFAULT_CONFIG });
  assert.deepEqual(plain(env.addon.getState().selected), []);
  env.start();
  assert.equal(env.service.messageCount, 0);
  env.observeCount();
  assert.deepEqual(env.published, [0]);
});

test("startup refuses the incompatible new-count badge mode without installing hooks", () => {
  const env = createEnvironment({
    prefs: { "mail.biff.use_new_count_in_badge": true },
  });
  assert.throws(
    () => env.start(),
    /Folder Notification Control requires mail\.biff\.use_new_count_in_badge=false/
  );
  assert.equal(env.service, undefined);
  assert.equal(env.addon.started, false);

  env.setUserPref("mail.biff.use_new_count_in_badge", false, false);
  env.start();
  assert.equal(env.service.messageCount, 2);
});

test("startup patches an already loaded service and notifies an early manager listener", () => {
  const env = createEnvironment();
  env.loadServiceBeforeStartup();
  assert.equal(env.service.messageCount, 7);
  const counts = [];
  env.service.addListener({
    onCountChanged(count) {
      counts.push(count);
    },
  });

  env.start();
  assert.equal(env.service.messageCount, 2);
  assert.deepEqual(counts, [7, 2]);

  const envWithManager = createEnvironment();
  envWithManager.evaluateManager();
  envWithManager.manager.init();
  assert.equal(envWithManager.manager._unreadMailCount, 7);
  envWithManager.start();
  assert.equal(envWithManager.manager._unreadMailCount, 2);
});

test("multiple selected folders dedupe copies and keep read/unread updates accurate", () => {
  const env = createEnvironment({
    prefs: { "mail.notification.count.inbox_only": true },
  });
  env.addMessageRaw(env.inbox, 101, {
    messageId: "shared@example.invalid",
  });
  env.addMessageRaw(env.target, 201, {
    messageId: "shared@example.invalid",
  });
  env.setStoredSelection([env.inbox.URI, env.target.URI]);
  env.start();
  env.observeCount();

  // 8 in Inbox + 3 in example-work, sharing one Message-ID.
  assert.equal(env.service.messageCount, 10);
  assert.deepEqual(env.published, [10]);

  env.addMessage(env.inbox, 102, {
    messageId: "both@example.invalid",
  });
  assert.equal(env.service.messageCount, 11);
  env.addMessage(env.target, 202, {
    messageId: "both@example.invalid",
  });
  assert.equal(env.service.messageCount, 11);

  // Read in only one selected folder: the other copy is still unread.
  env.markRead(env.inbox, 102, true);
  assert.equal(env.service.messageCount, 11);
  env.markRead(env.target, 202, true);
  assert.equal(env.service.messageCount, 10);
  env.markRead(env.target, 202, false);
  assert.equal(env.service.messageCount, 11);

  // Shared message remains counted until read in both folders.
  env.markRead(env.inbox, 101, true);
  assert.equal(env.service.messageCount, 11);
  env.markRead(env.target, 201, true);
  assert.equal(env.service.messageCount, 10);
  assert.ok(env.published.includes(10));
  assert.ok(env.published.includes(11));
});

test("duplicate Message-IDs inside one folder preserve native multiplicity", () => {
  const env = createEnvironment();
  const empty = env.addFolderRaw(
    env.root,
    "Empty",
    MAIL_FLAGS.Mail,
    "Empty"
  );
  // example-work has work-1 and work-2; add a second physical work-1 copy.
  env.addMessageRaw(env.target, 3, {
    messageId: "work-1@example.invalid",
  });
  env.setStoredSelection([env.target.URI, empty.URI]);
  env.start();
  assert.equal(env.target.getNumUnread(false), 3);
  assert.equal(env.service.messageCount, 3);

  // A single copy of work-2 in the second folder overlaps without adding.
  env.addMessage(empty, 1, {
    messageId: "work-2@example.invalid",
  });
  assert.equal(env.service.messageCount, 3);

  // The larger per-folder multiplicity wins for an identity present in both
  // folders: three copies in the second folder versus two in the first.
  env.addMessage(empty, 2, {
    messageId: "work-1@example.invalid",
  });
  env.addMessage(empty, 3, {
    messageId: "work-1@example.invalid",
  });
  env.addMessage(empty, 4, {
    messageId: "work-1@example.invalid",
  });
  assert.equal(env.service.messageCount, 4);
});

test("Gmail message identity takes precedence over differing Message-IDs", () => {
  const env = createEnvironment({
    prefs: { "mail.notification.count.inbox_only": false },
  });
  env.addMessageRaw(env.inbox, 301, {
    messageId: "inbox-copy@example.invalid",
    gmId: "1840000000000000001",
  });
  env.addMessageRaw(env.target, 301, {
    messageId: "label-copy@example.invalid",
    gmId: "1840000000000000001",
  });
  env.setStoredSelection([env.inbox.URI, env.target.URI]);
  env.start();
  assert.equal(env.service.messageCount, 10);
});

test("same Message-ID in two different accounts is counted separately", () => {
  const env = createEnvironment();
  const second = env.addAccount("account2", {
    hostname: "imap.example.com",
    identity: "other@example.com",
  });
  const secondFolder = env.addFolderRaw(
    second.root,
    "example-work",
    MAIL_FLAGS.Mail,
    "example-work"
  );
  env.addMessageRaw(secondFolder, 1, {
    messageId: "work-1@example.invalid",
  });
  env.setStoredSelection([env.target.URI, secondFolder.URI]);
  env.start();
  assert.equal(env.service.messageCount, 3);
});

test("database failures and short scans fall back without undercounting", () => {
  const failed = createEnvironment();
  failed.setStoredSelection([failed.target.URI, failed.other.URI]);
  failed.target.msgDatabase = {
    listAllKeys() {
      throw new Error("database unavailable");
    },
  };
  failed.start();
  // target 2 synthetic + Other 5 scanned, no unsafe collapse.
  assert.equal(failed.service.messageCount, 7);

  const short = createEnvironment();
  const empty = short.addFolderRaw(
    short.root,
    "Empty",
    MAIL_FLAGS.Mail,
    "Empty"
  );
  short.setStoredSelection([short.target.URI, empty.URI]);
  short.target.msgDatabase.listAllKeys = () => [1];
  short.start();
  assert.equal(short.target.getNumUnread(false), 2);
  assert.equal(short.service.messageCount, 2);
});

test("selection API validates, persists, applies immediately, and survives restart", () => {
  const env = createEnvironment({ config: DEFAULT_CONFIG });
  env.start();
  env.observeCount();
  assert.deepEqual(env.published, [0]);

  const state = plain(env.addon.setSelectedFolders([
    env.target.URI,
    env.target.URI,
    env.special.URI,
    env.virtual.URI,
    env.root.URI,
    "not-a-folder",
    42,
  ]));
  assert.deepEqual(state.selected, [env.target.URI]);
  assert.equal(
    env.prefs.getStringPref(SELECTED_PREF, ""),
    JSON.stringify([env.target.URI])
  );
  assert.equal(env.prefs._saved.length, 1);
  assert.equal(env.service.messageCount, 2);
  assert.ok(!state.selected.includes(env.subfolder.URI));

  env.setStoredSelectionLive([
    env.inbox.URI,
    env.subfolder.URI,
    env.special.URI,
  ]);
  assert.deepEqual(
    plain(env.addon.getState().selected),
    [env.inbox.URI, env.subfolder.URI].sort()
  );
  assert.equal(env.service.messageCount, 11);

  const emptyState = plain(env.addon.setSelectedFolders([]));
  assert.deepEqual(emptyState.selected, []);
  assert.equal(env.prefs.getStringPref(SELECTED_PREF, ""), "[]");
  assert.equal(env.prefs._saved.length, 2);
  assert.equal(env.service.messageCount, 0);
  assert.ok(env.published.includes(11));
  assert.equal(env.published.at(-1), 0);

  const restartedEmpty = createEnvironment({
    config: EXAMPLE_WORK_CONFIG,
    prefs: { [SELECTED_PREF]: "[]" },
  });
  assert.deepEqual(plain(restartedEmpty.addon.getState().selected), []);
  restartedEmpty.start();
  assert.equal(restartedEmpty.service.messageCount, 0);

  const restartedPreset = createEnvironment({ config: EXAMPLE_WORK_CONFIG });
  restartedPreset.start();
  assert.deepEqual(plain(restartedPreset.addon.getState().selected), [
    TARGET_RULE_URI,
  ]);
  assert.equal(restartedPreset.service.messageCount, 2);
});

test("alerts and sounds only follow selected folders, including non-Inbox labels", async () => {
  const { env, alertCalls, soundCalls } = managerEnvironment();

  env.addNewMessage(env.inbox, 900, {
    messageId: "new-inbox@example.invalid",
    dateInSeconds: 900,
  });
  env.addNewMessage(env.other, 901, {
    messageId: "new-other@example.invalid",
    dateInSeconds: 901,
  });
  env.addNewMessage(env.subfolder, 902, {
    messageId: "new-sub@example.invalid",
    dateInSeconds: 902,
  });

  for (const folder of [env.inbox, env.other, env.subfolder, env.root]) {
    await env.notifyNewMailDirect(folder);
  }
  assert.deepEqual(alertCalls, []);
  assert.deepEqual(soundCalls, []);

  env.addNewMessage(env.target, 910, {
    messageId: "new-label@example.invalid",
    dateInSeconds: 910,
  });
  await env.notifyNewMailDirect(env.root);
  assert.deepEqual(alertCalls, [
    {
      uri: env.target.URI,
      keys: [910],
      numNewMessages: 1,
    },
  ]);
  assert.deepEqual(soundCalls, ["mail.biff.play_sound"]);

  // Native alert preference remains authoritative.
  env.clearNewKeys(env.target);
  env.setUserPref("mail.biff.show_alert", false, false);
  env.addNewMessage(env.target, 911, {
    messageId: "sound-only@example.invalid",
    dateInSeconds: 911,
  });
  await env.notifyNewMailDirect(env.target);
  assert.equal(alertCalls.length, 1);
  assert.deepEqual(soundCalls, [
    "mail.biff.play_sound",
    "mail.biff.play_sound",
  ]);

  // Native sound preference remains authoritative.
  env.clearNewKeys(env.target);
  env.setUserPref("mail.biff.show_alert", true, false);
  env.setUserPref("mail.biff.play_sound", false, false);
  env.addNewMessage(env.target, 912, {
    messageId: "alert-only@example.invalid",
    dateInSeconds: 912,
  });
  await env.notifyNewMailDirect(env.target);
  assert.equal(alertCalls.length, 2);
  assert.equal(soundCalls.length, 2);

  // Native Do Not Disturb handling still suppresses only the sound.
  env.clearNewKeys(env.target);
  env.setUserPref("mail.biff.play_sound", true, false);
  env.osIntegration.isInDoNotDisturbMode = true;
  env.addNewMessage(env.target, 913, {
    messageId: "dnd@example.invalid",
    dateInSeconds: 913,
  });
  await env.notifyNewMailDirect(env.target);
  assert.equal(alertCalls.length, 3);
  assert.equal(soundCalls.length, 2);
  env.osIntegration.isInDoNotDisturbMode = false;
});

test("new-mail discovery loads lazy folders and honors special/virtual exclusions", async () => {
  const { env, alertCalls } = managerEnvironment();
  env.addNewMessage(env.target, 920, {
    messageId: "lazy-label@example.invalid",
    dateInSeconds: 920,
  });

  // Simulate a changed root whose in-memory descendants are incomplete, as can
  // happen for Gmail labels not yet shown in the folder pane.
  const descriptor = Object.getOwnPropertyDescriptor(env.root, "descendants");
  Object.defineProperty(env.root, "descendants", {
    configurable: true,
    get: () => [env.inbox],
  });
  try {
    assert.equal(
      env.manager._getFirstRealFolderWithNewMail(env.root)?.URI,
      env.target.URI
    );
    await env.notifyNewMailDirect(env.root);
    assert.equal(alertCalls.length, 1);
    assert.equal(alertCalls[0].uri, env.target.URI);
  } finally {
    Object.defineProperty(env.root, "descendants", descriptor);
  }

  // Even if corrupted state tried to select special/virtual folders, the
  // manager wrapper still excludes them like Thunderbird does.
  env.addon.selection.add(env.special.URI);
  env.addon.selection.add(env.virtual.URI);
  env.addNewMessage(env.special, 930, {
    messageId: "special@example.invalid",
    dateInSeconds: 930,
  });
  env.addNewMessage(env.virtual, 931, {
    messageId: "virtual@example.invalid",
    dateInSeconds: 931,
  });
  assert.equal(env.manager._getFirstRealFolderWithNewMail(env.special), null);
  assert.equal(env.manager._getFirstRealFolderWithNewMail(env.virtual), null);
});

test("marking a message unread again updates the badge without alerting", async () => {
  const { env, alertCalls, soundCalls } = managerEnvironment();
  env.observeCount();
  const before = env.service.messageCount;

  env.addNewMessage(env.target, 940, {
    messageId: "arrival@example.invalid",
    dateInSeconds: 940,
  });
  assert.equal(env.service.messageCount, before + 1);
  await env.notifyNewMailDirect(env.target);
  assert.equal(alertCalls.length, 1);
  assert.equal(soundCalls.length, 1);

  env.markRead(env.target, 940, true);
  assert.equal(env.service.messageCount, before);
  env.markRead(env.target, 940, false);
  assert.equal(env.service.messageCount, before + 1);
  assert.equal(env.target.newKeys.length, 0);

  await env.notifyNewMailDirect(env.target);
  env.manager.onFolderIntPropertyChanged(
    env.target,
    "TotalUnreadMessages",
    before,
    before + 1
  );
  assert.equal(alertCalls.length, 1);
  assert.equal(soundCalls.length, 1);
});

test("live disable restores native count/alerts and re-enable reapplies the filter", () => {
  const { env, alertCalls } = managerEnvironment();
  env.observeCount();
  assert.deepEqual(env.published, [2]);

  env.addon.onShutdown(false);
  assert.equal(env.addon.started, false);
  assert.equal(env.service.messageCount, 7);
  assert.equal(env.service.confirmShouldCount(env.inbox), true);
  assert.equal(env.service.confirmShouldCount(env.target), false);

  env.addNewMessage(env.inbox, 950, {
    messageId: "native-inbox@example.invalid",
    dateInSeconds: 950,
  });
  assert.equal(
    env.manager._getFirstRealFolderWithNewMail(env.inbox)?.URI,
    env.inbox.URI
  );
  env.addMessage(env.inbox, 951, {
    messageId: "native-inbox-unread@example.invalid",
  });
  assert.equal(env.service.messageCount, 9);
  assert.equal(alertCalls.length, 0);

  env.start();
  assert.equal(env.addon.started, true);
  assert.equal(env.service.messageCount, 2);
  assert.equal(env.published.at(-1), 2);
  assert.equal(
    env.manager._getFirstRealFolderWithNewMail(env.inbox),
    null
  );

  env.addNewMessage(env.target, 952, {
    messageId: "selected-after-enable@example.invalid",
    dateInSeconds: 952,
  });
  assert.equal(
    env.manager._getFirstRealFolderWithNewMail(env.target)?.URI,
    env.target.URI
  );
  assert.ok(env.published.includes(7));
  assert.ok(env.published.includes(9));
});

test("application shutdown restores native hooks without re-seeding the count", () => {
  const { env } = managerEnvironment();
  env.observeCount();
  assert.equal(env.service.messageCount, 2);

  env.addon.onShutdown(true);
  env.addon.onShutdown(true);

  assert.equal(env.service.messageCount, 2);
  assert.equal(env.service.confirmShouldCount(env.inbox), true);
  assert.equal(env.service.confirmShouldCount(env.target), false);

  env.addNewMessage(env.inbox, 960, {
    messageId: "native-shutdown@example.invalid",
    dateInSeconds: 960,
  });
  assert.equal(
    env.manager._getFirstRealFolderWithNewMail(env.inbox)?.URI,
    env.inbox.URI
  );
});
