/* global ExtensionAPI, Services, ChromeUtils, Ci, installationDefaults */

// installationDefaults is injected by build.py from config/*.json. The source
// logic below is installation-independent.

const SELECTED_FOLDERS_PREF =
  "extensions.folder-notification-control.selectedFolders";
const SERVICE_MODULE = "resource:///modules/MailNotificationService.sys.mjs";
const MANAGER_MODULE = "resource:///modules/MailNotificationManager.sys.mjs";
const SKIPPED_SERVER_TYPES = new Set(["rss", "nntp", "im"]);
const PREF_INVALID = 0;
const PREF_STRING = 32;

this.folderNotificationControl = class extends ExtensionAPI {
  constructor(extension) {
    super(extension);
    this.started = false;
    this.filter = null;
    this.prefObserver = null;
    this.writingPref = false;
    this.service = null;
    this.manager = null;
    this.mailServices = null;
    this.servicePatches = null;
    this.managerPatches = null;
    this.folders = new Map();
    this.folderInfo = new Map();
    this.accountKeysByURI = new Map();
    this.accounts = [];
    this.selection = new Set();
    this.unreadCache = new Map();
    this.defaultRules =
      installationDefaults &&
      Array.isArray(installationDefaults.defaultSelectedFolders)
        ? installationDefaults.defaultSelectedFolders
        : [];
  }

  getAPI(_context) {
    const api = this;
    return {
      folderNotificationControl: {
        async getState() {
          return api.getState();
        },
        async setSelectedFolders(folderURIs) {
          return api.setSelectedFolders(folderURIs);
        },
      },
    };
  }

  emailServices() {
    if (!this.mailServices) {
      const { MailServices } = ChromeUtils.importESModule(
        "resource:///modules/MailServices.sys.mjs"
      );
      this.mailServices = MailServices;
    }
    return this.mailServices;
  }

  onStartup() {
    if (this.started) {
      return;
    }
    if (Services.prefs.getBoolPref("mail.biff.use_new_count_in_badge", false)) {
      throw new Error(
        "Folder Notification Control requires mail.biff.use_new_count_in_badge=false"
      );
    }

    try {
      this.emailServices();
      this.refreshFolders();

      // Thunderbird invokes this observer synchronously for every candidate
      // folder, including folders excluded by the inbox-only preference. The
      // observer therefore overrides inbox-only, while still refusing special,
      // virtual or non-mail folders.
      this.filter = {
        observe: (subject, _topic, folderURI) => {
          let folder = this.folders.get(folderURI);
          if (!folder) {
            // A folder may have been created after startup (or loaded lazily).
            this.refreshFolders();
            folder = this.folders.get(folderURI);
          }
          const shouldCount =
            !!folder &&
            this.selection.has(folderURI) &&
            this.isEligibleFolder(folder);
          subject.QueryInterface(Ci.nsISupportsPRBool).data = shouldCount;
        },
      };
      Services.obs.addObserver(this.filter, "before-count-unread-for-folder");

      this.patchService();
      this.patchManager();

      this.started = true;
      this.seedCount();

      const api = this;
      this.prefObserver = {
        QueryInterface() {
          return this;
        },
        observe(_subject, _topic, data) {
          if (data !== SELECTED_FOLDERS_PREF) {
            return;
          }
          api.onSelectionPrefChanged();
        },
      };
      Services.prefs.addObserver(SELECTED_FOLDERS_PREF, this.prefObserver);
    } catch (error) {
      this.onShutdown(false);
      throw error;
    }
  }

  onShutdown(isAppShutdown) {
    if (!this.started && !this.filter && !this.service) {
      return;
    }

    if (this.filter) {
      try {
        Services.obs.removeObserver(
          this.filter,
          "before-count-unread-for-folder"
        );
      } catch (_error) {}
      this.filter = null;
    }

    if (this.prefObserver) {
      try {
        Services.prefs.removeObserver(
          SELECTED_FOLDERS_PREF,
          this.prefObserver
        );
      } catch (_error) {}
      this.prefObserver = null;
    }

    if (this.managerPatches) {
      this.restoreMethod(
        this.manager,
        "_getFirstRealFolderWithNewMail",
        this.managerPatches
      );
      this.managerPatches = null;
    }
    if (this.servicePatches) {
      this.restoreMethod(
        this.service,
        "onFolderIntPropertyChanged",
        this.servicePatches.onFolderInt
      );
      this.restoreMethod(
        this.service,
        "_notifyListeners",
        this.servicePatches.notifyListeners
      );
    }

    const service = this.service;
    const originalNotify = this.servicePatches?.notifyListeners.original;
    const mailServices = this.mailServices;
    this.started = false;
    this.service = null;
    this.manager = null;
    this.mailServices = null;
    this.servicePatches = null;

    if (!isAppShutdown && service && originalNotify && mailServices) {
      // Restore the native accumulated count once, using the same native
      // routine as startup, after the filtering observer has been removed.
      try {
        let total = 0;
        for (const server of mailServices.accounts.allServers) {
          if (
            server.type !== "rss" &&
            server.type !== "nntp" &&
            server.rootFolder
          ) {
            total += service.countUnread(server.rootFolder);
          }
        }
        service.unreadCount = total;
        originalNotify.call(service, total);
      } catch (_error) {}
    }

    this.folders = new Map();
    this.folderInfo = new Map();
    this.accountKeysByURI = new Map();
    this.accounts = [];
    this.selection = new Set();
    this.unreadCache = new Map();
  }

  onSelectionPrefChanged() {
    if (!this.started || this.writingPref) {
      return;
    }
    this.refreshFolders();
    this.applySelectedCount();
  }

  patchService() {
    const { MailNotificationService: service } =
      ChromeUtils.importESModule(SERVICE_MODULE);
    this.service = service;

    const originalOnFolder = service.onFolderIntPropertyChanged;
    const hadOwnOnFolder = Object.prototype.hasOwnProperty.call(
      service,
      "onFolderIntPropertyChanged"
    );
    const api = this;
    service.onFolderIntPropertyChanged = function (
      folder,
      property,
      oldValue,
      newValue
    ) {
      if (
        api.started &&
        folder &&
        property === "TotalUnreadMessages" &&
        typeof folder.URI === "string"
      ) {
        // Invalidate before the native handler notifies listeners (including
        // our _notifyListeners wrapper), so read/unread changes rescan fresh.
        api.unreadCache.delete(folder.URI);
      }
      return originalOnFolder.call(this, folder, property, oldValue, newValue);
    };

    const originalNotify = service._notifyListeners;
    const hadOwnNotify = Object.prototype.hasOwnProperty.call(
      service,
      "_notifyListeners"
    );
    service._notifyListeners = function (value) {
      if (
        !api.started ||
        api.service !== this ||
        this.useNewCountInBadge
      ) {
        return originalNotify.call(this, value);
      }
      let total;
      try {
        total = api.computeTotalUnread();
      } catch (_error) {
        return originalNotify.call(this, value);
      }
      this.unreadCount = total;
      return originalNotify.call(this, total);
    };

    this.servicePatches = {
      onFolderInt: {
        original: originalOnFolder,
        hadOwn: hadOwnOnFolder,
      },
      notifyListeners: {
        original: originalNotify,
        hadOwn: hadOwnNotify,
      },
    };
  }

  patchManager() {
    const { MailNotificationManager: manager } =
      ChromeUtils.importESModule(MANAGER_MODULE);
    this.manager = manager;

    const original = manager._getFirstRealFolderWithNewMail;
    const hadOwn = Object.prototype.hasOwnProperty.call(
      manager,
      "_getFirstRealFolderWithNewMail"
    );
    const api = this;

    manager._getFirstRealFolderWithNewMail = function (changedFolder) {
      if (!api.started || !changedFolder) {
        return original.call(this, changedFolder);
      }
      let folders = [];
      try {
        if (typeof changedFolder.getFoldersWithFlags === "function") {
          // Loads not-yet-in-memory descendants too, which matters for Gmail
          // labels when the changed folder is the server root.
          folders = Array.from(changedFolder.getFoldersWithFlags(0));
        } else if (Array.isArray(changedFolder.descendants)) {
          folders = [changedFolder, ...changedFolder.descendants];
        } else {
          folders = [changedFolder];
        }
      } catch (_error) {
        return original.call(this, changedFolder);
      }

      for (const folder of folders) {
        if (!folder || typeof folder.URI !== "string") {
          continue;
        }
        if (!api.folders.has(folder.URI)) {
          api.refreshFolders();
        }
        if (!api.selection.has(folder.URI)) {
          continue;
        }
        if (!api.isEligibleFolder(folder)) {
          continue;
        }
        const flags = Number(folder.flags || 0);
        if (
          !(flags & Ci.nsMsgFolderFlags.Inbox) &&
          flags &
            (Ci.nsMsgFolderFlags.SpecialUse | Ci.nsMsgFolderFlags.Virtual)
        ) {
          // Keep Thunderbird's native exclusion of special folders (other
          // than Inbox) and virtual folders.
          continue;
        }
        let keys;
        try {
          keys = this._getNewMsgKeysNotNotified(folder);
        } catch (_error) {
          keys = [];
        }
        if (keys && keys.length > 0) {
          return folder;
        }
      }
      return null;
    };

    this.managerPatches = {
      original,
      hadOwn,
    };
  }

  restoreMethod(target, methodName, patch) {
    if (!target || !patch) {
      return;
    }
    try {
      if (patch.hadOwn) {
        target[methodName] = patch.original;
      } else {
        delete target[methodName];
      }
    } catch (_error) {}
  }

  seedCount() {
    if (!this.service || !this.servicePatches) {
      return;
    }
    const total = this.computeTotalUnread();
    this.service.unreadCount = total;
    this.servicePatches.notifyListeners.original.call(this.service, total);
  }

  applySelectedCount() {
    if (
      !this.started ||
      !this.service ||
      !this.servicePatches ||
      this.service.useNewCountInBadge
    ) {
      return;
    }
    try {
      const total = this.computeTotalUnread();
      this.service.unreadCount = total;
      this.servicePatches.notifyListeners.original.call(this.service, total);
    } catch (_error) {}
  }

  hasStoredSelection() {
    try {
      if (
        typeof Services.prefs.getPrefType === "function" &&
        Services.prefs.getPrefType(SELECTED_FOLDERS_PREF) !== PREF_INVALID
      ) {
        return true;
      }
    } catch (_error) {}
    try {
      return Services.prefs.prefHasUserValue(SELECTED_FOLDERS_PREF);
    } catch (_error) {
      return false;
    }
  }

  readStoredSelection() {
    try {
      const raw = Services.prefs.getStringPref(SELECTED_FOLDERS_PREF, "");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_error) {
      return [];
    }
  }

  reloadSelection() {
    const selected = new Set();
    if (this.hasStoredSelection()) {
      for (const uri of this.readStoredSelection()) {
        if (typeof uri !== "string") {
          continue;
        }
        const info = this.folderInfo.get(uri);
        if (info) {
          selected.add(uri);
        }
      }
    } else {
      for (const info of this.folderInfo.values()) {
        const folder = info.folder;
        if (
          this.defaultRules.some(rule =>
            this.ruleMatchesFolder(rule, folder, info)
          )
        ) {
          selected.add(info.uri);
        }
      }
    }
    this.selection = selected;
  }

  selectionKey() {
    return Array.from(this.selection).sort().join("\n");
  }

  ruleMatchesFolder(rule, folder, info) {
    if (!rule || typeof rule !== "object") {
      return false;
    }
    if (typeof rule.folderURI === "string") {
      return folder.URI === rule.folderURI;
    }
    let matchedAny = false;
    const server = folder.server || {};
    if (typeof rule.serverType === "string") {
      matchedAny = true;
      if (server.type !== rule.serverType) {
        return false;
      }
    }
    if (typeof rule.hostname === "string") {
      matchedAny = true;
      if (server.hostname !== rule.hostname) {
        return false;
      }
    }
    if (typeof rule.path === "string") {
      matchedAny = true;
      if (info.path !== rule.path) {
        return false;
      }
    }
    if (typeof rule.name === "string") {
      matchedAny = true;
      if (info.name !== rule.name) {
        return false;
      }
    }
    return matchedAny;
  }

  refreshFolders() {
    const previousSelection = this.selectionKey();
    const folders = new Map();
    const folderInfo = new Map();
    const accountKeysByURI = new Map();
    const accounts = [];

    let mailAccounts = [];
    try {
      mailAccounts = Array.from(
        this.emailServices().accounts.accounts || []
      );
    } catch (_error) {
      mailAccounts = [];
    }

    for (const account of mailAccounts) {
      const server = account && account.incomingServer;
      if (!server || !server.rootFolder) {
        continue;
      }
      if (
        SKIPPED_SERVER_TYPES.has(server.type) ||
        server.hostname === "smart mailboxes"
      ) {
        continue;
      }
      const root = server.rootFolder;
      let flat = [];
      try {
        flat =
          typeof root.getFoldersWithFlags === "function"
            ? Array.from(root.getFoldersWithFlags(0))
            : [root];
      } catch (_error) {
        flat = [root];
      }

      const ordered = [];
      const seen = new Set();
      for (const folder of flat) {
        if (!folder || typeof folder.URI !== "string" || seen.has(folder.URI)) {
          continue;
        }
        seen.add(folder.URI);
        ordered.push(folder);
      }
      if (!seen.has(root.URI)) {
        ordered.unshift(root);
        seen.add(root.URI);
      }

      const accountKey = account.key || "";
      for (const folder of ordered) {
        folders.set(folder.URI, folder);
        accountKeysByURI.set(folder.URI, accountKey);
      }

      const accountFolders = [];
      for (const folder of ordered) {
        if (folder.URI === root.URI || !this.isEligibleFolder(folder)) {
          continue;
        }
        const name = this.folderName(folder);
        const path = this.folderPathFor(folder, root);
        const depth = this.folderDepth(folder, root);
        const info = {
          uri: folder.URI,
          name,
          path,
          depth,
          accountKey,
          folder,
        };
        folderInfo.set(folder.URI, info);
        accountFolders.push({
          uri: info.uri,
          name: info.name,
          path: info.path,
          depth: info.depth,
        });
      }

      if (accountFolders.length === 0) {
        continue;
      }
      accounts.push({
        key: accountKey,
        name: server.prettyName || server.name || accountKey || "Account",
        type: server.type || "",
        hostname: server.hostname || "",
        identity: this.accountIdentity(account, server),
        folders: accountFolders,
      });
    }

    this.folders = folders;
    this.folderInfo = folderInfo;
    this.accountKeysByURI = accountKeysByURI;
    this.accounts = accounts;
    this.unreadCache.clear();
    this.reloadSelection();
    return this.selectionKey() !== previousSelection;
  }

  accountIdentity(account, server) {
    try {
      const identities = Array.from(account.identities || []);
      for (const identity of identities) {
        const email = identity && (identity.email || identity.useremail);
        if (email) {
          return String(email);
        }
      }
    } catch (_error) {}
    return String(server.username || server.userName || "");
  }

  folderName(folder) {
    return String(
      folder.localizedName ||
        folder.name ||
        (typeof folder.URI === "string" ? folder.URI : "")
    );
  }

  folderPathFor(folder, root) {
    if (folder.URI === root.URI) {
      return "/";
    }
    const server = folder.server || {};
    if (server.type === "imap" && folder.URI.startsWith(root.URI)) {
      const suffix = folder.URI.slice(root.URI.length);
      return suffix.startsWith("/") ? suffix : `/${suffix}`;
    }
    try {
      if (Services.io && Services.io.newURI) {
        const path = Services.io.newURI(folder.URI).filePath;
        return path
          .split("/")
          .map(part => decodeURIComponent(part))
          .join("/");
      }
    } catch (_error) {}
    return `/${this.folderName(folder)}`;
  }

  folderDepth(folder, root) {
    let depth = 0;
    let current = null;
    try {
      current = folder.parent;
    } catch (_error) {}
    let guard = 0;
    while (
      current &&
      current.URI !== root.URI &&
      guard++ < 64
    ) {
      depth++;
      try {
        current = current.parent;
      } catch (_error) {
        break;
      }
    }
    return depth;
  }

  isEligibleFolder(folder) {
    if (!folder || typeof folder.URI !== "string") {
      return false;
    }
    const server = folder.server;
    if (!server || SKIPPED_SERVER_TYPES.has(server.type)) {
      return false;
    }
    if (server.hostname === "smart mailboxes") {
      return false;
    }
    const flags = Number(folder.flags || 0);
    const F = Ci.nsMsgFolderFlags;
    if (!(flags & F.Mail)) {
      return false;
    }
    if (flags & F.Virtual) {
      return false;
    }
    if ((flags & F.SpecialUse) && !(flags & F.Inbox)) {
      return false;
    }
    if (folder.isServer) {
      return false;
    }
    if (server.rootFolder && folder.URI === server.rootFolder.URI) {
      return false;
    }
    return true;
  }

  accountKeyForFolder(folder) {
    return (
      this.accountKeysByURI.get(folder.URI) ||
      folder.server?.key ||
      folder.server?.hostname ||
      ""
    );
  }

  resolveSelectedFolders() {
    const result = [];
    for (const uri of this.selection) {
      const folder = this.folders.get(uri);
      if (folder && this.isEligibleFolder(folder)) {
        result.push(folder);
      }
    }
    return result;
  }

  hasUnresolvedSelectedFolder() {
    for (const uri of this.selection) {
      if (!this.folders.has(uri)) {
        return true;
      }
    }
    return false;
  }

  computeTotalUnread() {
    let folders = this.resolveSelectedFolders();
    if (this.hasUnresolvedSelectedFolder()) {
      this.refreshFolders();
      folders = this.resolveSelectedFolders();
    }
    if (folders.length === 0) {
      return 0;
    }
    if (folders.length === 1) {
      return this.safeUnread(folders[0]);
    }

    // Count each physical message once across selected folders, while
    // preserving duplicate Message-IDs inside a single folder the way the
    // native unread counter does. For an identity present in several folders,
    // the largest per-folder multiplicity wins.
    const maxMultiplicity = new Map();
    for (const folder of folders) {
      const accountKey = this.accountKeyForFolder(folder);
      const localCounts = new Map();
      for (const id of this.getUnreadIdentities(folder)) {
        const key = `${accountKey}\u0000${id}`;
        localCounts.set(key, (localCounts.get(key) || 0) + 1);
      }
      for (const [key, count] of localCounts) {
        maxMultiplicity.set(
          key,
          Math.max(maxMultiplicity.get(key) || 0, count)
        );
      }
    }
    let total = 0;
    for (const count of maxMultiplicity.values()) {
      total += count;
    }
    return total;
  }

  safeUnread(folder) {
    try {
      const count = Number(folder.getNumUnread(false));
      return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    } catch (_error) {
      return 0;
    }
  }

  getUnreadIdentities(folder) {
    const unread = this.safeUnread(folder);
    if (unread <= 0) {
      return [];
    }
    const cached = this.unreadCache.get(folder.URI);
    if (cached && cached.folder === folder && cached.unread === unread) {
      return cached.ids;
    }
    const ids = this.scanUnreadIdentities(folder, unread);
    this.unreadCache.set(folder.URI, {
      folder,
      unread,
      ids,
    });
    return ids;
  }

  scanUnreadIdentities(folder, expectedUnread) {
    let db = null;
    try {
      db = folder.msgDatabase;
    } catch (_error) {
      db = null;
    }
    if (!db || typeof db.listAllKeys !== "function") {
      return this.fallbackUnreadIds(folder, expectedUnread);
    }

    let keys;
    try {
      keys = Array.from(db.listAllKeys());
    } catch (_error) {
      return this.fallbackUnreadIds(folder, expectedUnread);
    }

    const ids = [];
    let unreadSeen = 0;
    for (const key of keys) {
      let read = false;
      let header = null;
      if (typeof db.isRead === "function") {
        try {
          read = !!db.isRead(key);
        } catch (_error) {
          read = false;
        }
        if (read) {
          continue;
        }
        try {
          header = db.getMsgHdrForKey(key);
        } catch (_error) {
          header = null;
        }
        if (header && typeof header.isRead === "boolean" && header.isRead) {
          continue;
        }
      } else {
        try {
          header = db.getMsgHdrForKey(key);
        } catch (_error) {
          header = null;
        }
        if (!header) {
          continue;
        }
        if (typeof header.isRead === "boolean" && header.isRead) {
          continue;
        }
      }
      if (!header) {
        continue;
      }
      unreadSeen++;
      ids.push(this.messageIdentity(folder, header, key));
    }

    // If any unread headers could not be read, keep the count conservative
    // instead of silently under-reporting.
    for (let index = unreadSeen; index < expectedUnread; index++) {
      ids.push(`fallback:${folder.URI}#${index}`);
    }
    return ids;
  }

  fallbackUnreadIds(folder, count) {
    const ids = [];
    for (let index = 0; index < count; index++) {
      ids.push(`fallback:${folder.URI}#${index}`);
    }
    return ids;
  }

  messageIdentity(folder, header, key) {
    let gmId = "";
    try {
      if (typeof header.getStringProperty === "function") {
        gmId = header.getStringProperty("X-GM-MSGID") || "";
      }
    } catch (_error) {}
    gmId = String(gmId).trim();
    if (gmId) {
      return `gm:${gmId}`;
    }

    let messageId = "";
    try {
      messageId = header.messageId || "";
    } catch (_error) {}
    messageId = String(messageId).trim();
    if (messageId) {
      return `mid:${messageId}`;
    }
    return `key:${folder.URI}#${key}`;
  }

  getState() {
    const selectionChanged = this.refreshFolders();
    if (
      selectionChanged &&
      this.started &&
      this.service &&
      this.servicePatches
    ) {
      this.applySelectedCount();
    }
    return {
      accounts: this.accounts.map(account => ({
        key: account.key,
        name: account.name,
        type: account.type,
        hostname: account.hostname,
        identity: account.identity,
        folders: account.folders.map(folder => ({
          uri: folder.uri,
          name: folder.name,
          path: folder.path,
          depth: folder.depth,
        })),
      })),
      selected: Array.from(this.selection).sort(),
    };
  }

  setSelectedFolders(folderURIs) {
    this.refreshFolders();
    const valid = this.folderInfo;
    const selected = [];
    const seen = new Set();
    if (Array.isArray(folderURIs)) {
      for (const uri of folderURIs) {
        if (
          typeof uri !== "string" ||
          seen.has(uri) ||
          !valid.has(uri)
        ) {
          continue;
        }
        seen.add(uri);
        selected.push(uri);
      }
    }
    selected.sort();

    this.writingPref = true;
    try {
      Services.prefs.setStringPref(
        SELECTED_FOLDERS_PREF,
        JSON.stringify(selected)
      );
      Services.prefs.savePrefFile(null);
    } finally {
      this.writingPref = false;
    }

    this.unreadCache.clear();
    this.refreshFolders();
    this.applySelectedCount();
    return this.getState();
  }
};
