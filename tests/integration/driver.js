/* Test-only Experiment. Runs against a disposable offline Thunderbird profile. */
this.badgeProbe = class extends ExtensionAPI {
  onStartup() {
    if (this.started) {
      return;
    }
    this.started = true;
    const { setTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
    setTimeout(() => this.run(), 2500);
  }

  async run() {
    const { setTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
    const pause = (ms = 400) => new Promise(resolve => setTimeout(resolve, ms));
    const log = data => dump(`BADGE-TEST ${JSON.stringify({ time: Date.now(), ...data })}\n`);
    const SELECTED_PREF =
      "extensions.folder-notification-control.selectedFolders";
    try {
      const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
      const { MailNotificationService: service } = ChromeUtils.importESModule("resource:///modules/MailNotificationService.sys.mjs");
      const { MailNotificationManager: manager } = ChromeUtils.importESModule("resource:///modules/MailNotificationManager.sys.mjs");
      const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
      const addon = await AddonManager.getAddonByID("folder-notification-control@local.invalid");
      if (!addon?.isActive) {
        throw new Error("Production XPI is not active");
      }
      const server = MailServices.accounts.allServers.find(candidate => candidate.type === "imap");
      const root = server.rootFolder;
      const child = (name, flags) => {
        if (!root.containsChildNamed(name)) {
          root.QueryInterface(Ci.nsIMsgImapMailFolder).createClientSubfolderInfo(name, "/", 0, false);
        }
        const folder = root.getChildNamed(name);
        folder.QueryInterface(Ci.nsIMsgImapMailFolder).hierarchyDelimiter = "/";
        const current = folder.flags;
        const wanted = (current | Ci.nsMsgFolderFlags.Mail | flags);
        if (wanted !== current) {
          folder.setFlag(wanted);
        }
        return folder;
      };
      const inbox = child("INBOX", Ci.nsMsgFolderFlags.Inbox);
      const target = child("example-work", 0);
      const other = child("Other", 0);
      manager.init();

      const { ExtensionCommon } = ChromeUtils.importESModule(
        "resource://gre/modules/ExtensionCommon.sys.mjs"
      );
      const { ExtensionParent } = ChromeUtils.importESModule(
        "resource://gre/modules/ExtensionParent.sys.mjs"
      );
      const productionExtension = ExtensionParent.GlobalManager.getExtension(
        "folder-notification-control@local.invalid"
      );
      const apiCan = new ExtensionCommon.CanOfAPIs(
        { extension: productionExtension, envType: "addon_parent" },
        productionExtension.apiManager,
        {}
      );
      const getState = await apiCan.asyncFindAPIPath(
        "folderNotificationControl.getState"
      );
      const setSelectedFolders = await apiCan.asyncFindAPIPath(
        "folderNotificationControl.setSelectedFolders"
      );
      if (typeof getState !== "function" || typeof setSelectedFolders !== "function") {
        throw new Error("Options Experiment API path is not callable");
      }
      const optionsState = await getState();
      log({
        probe: "options-api",
        accounts: optionsState.accounts.length,
        folders: optionsState.accounts.reduce(
          (total, account) => total + account.folders.length,
          0
        ),
        selected: optionsState.selected,
      });

      const check = async (step, expected) => {
        await pause();
        const count = service.messageCount;
        log({
          step,
          count,
          expected,
          target: target.getNumUnread(false),
          inbox: inbox.getNumUnread(false),
          other: other.getNumUnread(false),
        });
        if (count !== expected) {
          throw new Error(`${step}: expected ${expected}, got ${count}`);
        }
      };
      function addHeader(folder, key, messageId, { flags = 0, dateSeconds } = {}) {
        const db = folder.msgDatabase;
        const header = db.createNewHdr(key);
        header.messageId = messageId;
        header.subject = messageId;
        const seconds = dateSeconds ?? Math.floor(Date.now() / 1000);
        header.date = seconds * 1_000_000;
        header.flags = flags;
        db.addNewHdrToDB(header, true);
        folder.updateSummaryTotals(true);
        db.summaryValid = true;
        db.commit(Ci.nsMsgDBCommitType.kLargeCommit);
        return header;
      }
      function setSelection(uris) {
        Services.prefs.setStringPref(SELECTED_PREF, JSON.stringify(uris));
        Services.prefs.savePrefFile(null);
      }

      let workHeader = null;
      let sharedInboxHeader = null;
      if (!Services.prefs.getBoolPref("extensions.badge-probe.seeded", false)) {
        await check("initial-zero", 0);
        addHeader(inbox, 1001, "personal@example.invalid");
        await check("personal-inbox", 0);
        addHeader(other, 1001, "other@example.invalid");
        await check("other-folder", 0);
        workHeader = addHeader(target, 2001, "shared-work@example.invalid");
        await check("work-unread", 1);
        sharedInboxHeader = addHeader(inbox, 1002, "shared-work@example.invalid");
        await check("same-message-in-inbox-single-selection", 1);
        target.markMessagesRead([workHeader], true);
        await check("work-read", 0);
        target.markMessagesRead([workHeader], false);
        await check("work-unread-again", 1);

        setSelection([inbox.URI, target.URI]);
        await check("two-folders-dedupe", 2);
        target.markMessagesRead([workHeader], true);
        await check("shared-read-target", 2);
        inbox.markMessagesRead([sharedInboxHeader], true);
        await check("shared-read-both", 1);
        target.markMessagesRead([workHeader], false);
        await check("work-unread-after-both", 2);
        setSelection([target.URI]);
        await check("target-only-live", 1);

        for (const folder of [inbox, target, other]) {
          folder.msgDatabase.commit(Ci.nsMsgDBCommitType.kLargeCommit);
        }
        Services.prefs.setBoolPref("extensions.badge-probe.seeded", true);
        Services.prefs.savePrefFile(null);
      } else {
        await check("restart", 1);
        addHeader(inbox, 1003, "native-extra@example.invalid");
        await check("filtered-after-inbox", 1);
        await addon.disable();
        await check("disabled", 2);
        await addon.enable();
        await check("reenabled", 1);

        await this.runAlertProbes({
          meta: { setTimeout, pause, log, addon, manager, service, inbox, target, other, root, setSelection, addHeader },
        });
      }
      log({ result: "PASS" });
    } catch (error) {
      log({ result: "FAIL", error: String(error), stack: error.stack });
    }
    Services.startup.quit(Ci.nsIAppStartup.eForceQuit);
  }

  async runAlertProbes({ meta }) {
    const {
      pause,
      log,
      addon,
      manager,
      inbox,
      target,
      other,
      root,
      addHeader,
    } = meta;
    const alerts = [];
    const sounds = [];
    const originalFill = manager._fillAlertInfo;
    const originalPlay = manager.playSound;
    const originalShowAlert = Services.prefs.getBoolPref("mail.biff.show_alert", false);
    const originalPlaySound = Services.prefs.getBoolPref("mail.biff.play_sound", false);
    let key = 3000;
    let seconds = Math.floor(Date.now() / 1000) + 5;
    const nextKey = () => ++key;
    const nextDate = () => ++seconds;
    const resetNew = folder => {
      folder.clearNewMessages();
      folder.msgDatabase.commit(Ci.nsMsgDBCommitType.kLargeCommit);
    };
    const addNewHeader = (folder, messageId) => {
      const header = addHeader(folder, nextKey(), messageId, {
        flags: Ci.nsMsgMessageFlags.New,
        dateSeconds: nextDate(),
      });
      folder.setNumNewMessages(folder.getNumNewMessages(false) + 1);
      return header;
    };
    manager._fillAlertInfo = (folder, newMsgKeys, numNewMessages) => {
      alerts.push({
        folder: folder.name,
        uri: folder.URI,
        keys: Array.from(newMsgKeys),
        numNewMessages,
      });
    };
    manager.playSound = branch => {
      sounds.push({
        enabled: branch.getBoolPref("", false),
        type: branch.getIntPref(".type", -1),
      });
    };
    Services.prefs.setBoolPref("mail.biff.show_alert", true);
    Services.prefs.setBoolPref("mail.biff.play_sound", true);
    Services.prefs.setBoolPref("mail.biff.use_system_alert", false);

    try {
      // Current persisted selection contains only example-work.
      const otherHeader = addNewHeader(other, "probe-other@example.invalid");
      log({
        probe: "new-mail-diagnostic",
        folder: "Other",
        newMessages: other.getNumNewMessages(false),
        newKeys: Array.from(other.msgDatabase.getNewList()),
      });
      await manager._notifyNewMail(other);
      await pause(100);
      log({
        probe: "alert-filter",
        case: "unselected-other",
        alerts: alerts.length,
        sounds: sounds.length,
      });
      other.markMessagesRead([otherHeader], true);
      other.markMessagesRead([otherHeader], false);
      resetNew(other);

      const targetHeader = addNewHeader(target, "probe-target@example.invalid");
      log({
        probe: "new-mail-diagnostic",
        folder: "example-work",
        newMessages: target.getNumNewMessages(false),
        newKeys: Array.from(target.msgDatabase.getNewList()),
      });
      await manager._notifyNewMail(root);
      await pause(100);
      log({
        probe: "alert-filter",
        case: "selected-target-from-root",
        alerts: alerts.length,
        sounds: sounds.length,
        folder: alerts[0]?.folder,
        uri: alerts[0]?.uri,
        keys: alerts[0]?.keys,
      });

      target.markMessagesRead([targetHeader], true);
      target.markMessagesRead([targetHeader], false);
      resetNew(target);
      await manager._notifyNewMail(target);
      await manager._notifyNewMail(root);
      await pause(100);
      log({
        probe: "alert-filter",
        case: "re-unread-no-alert",
        alerts: alerts.length,
        sounds: sounds.length,
        newMessages: target.getNumNewMessages(false),
      });

      addNewHeader(other, "probe-native-other@example.invalid");
      await manager._notifyNewMail(other);
      await pause(100);
      log({
        probe: "alert-filter",
        case: "other-still-filtered-before-disable",
        alerts: alerts.length,
        sounds: sounds.length,
      });

      await addon.disable();
      await pause(200);
      await manager._notifyNewMail(other);
      await pause(100);
      log({
        probe: "alert-filter",
        case: "native-after-disable",
        alerts: alerts.length,
        sounds: sounds.length,
        folder: alerts.at(-1)?.folder,
      });

      await addon.enable();
      resetNew(other);
      await manager._notifyNewMail(other);
      await pause(100);
      log({
        probe: "alert-filter",
        case: "filtered-after-reenable",
        alerts: alerts.length,
        sounds: sounds.length,
      });
    } finally {
      manager._fillAlertInfo = originalFill;
      manager.playSound = originalPlay;
      Services.prefs.setBoolPref("mail.biff.show_alert", originalShowAlert);
      Services.prefs.setBoolPref("mail.biff.play_sound", originalPlaySound);
    }
  }
};
