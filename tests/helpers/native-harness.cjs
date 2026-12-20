"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "../..");
const SERVICE_SOURCE = fs.readFileSync(process.env.TB_SERVICE_SOURCE, "utf8");
const MANAGER_SOURCE = fs.readFileSync(process.env.TB_MANAGER_SOURCE, "utf8");
const EXTENSION_SOURCE = fs.readFileSync(
  path.join(ROOT, "extension/api.js"),
  "utf8"
);
const DEFAULT_CONFIG = JSON.parse(
  fs.readFileSync(path.join(ROOT, "config/default.json"), "utf8")
);
const EXAMPLE_WORK_CONFIG = JSON.parse(
  fs.readFileSync(path.join(ROOT, "config/example-work.json"), "utf8")
);

const SELECTED_PREF = "extensions.folder-notification-control.selectedFolders";
const ROOT_URI = "imap://user%40gmail.com@imap.gmail.com";
const MAIL_FLAGS = {
  Mail: 4,
  Inbox: 0x1000,
  SpecialUse: 0x17300,
  Virtual: 32,
  Archive: 0x4000,
};

function createPrefs(initialValues = {}, defaults = {}) {
  const store = new Map(Object.entries(initialValues));
  const defaultStore = new Map(
    Object.entries({
      "mail.biff.use_new_count_in_badge": false,
      "mail.biff.show_alert": true,
      "mail.biff.play_sound": true,
      "mail.biff.play_sound.type": 0,
      "mail.biff.play_sound.url": "",
      "mail.biff.show_badge": true,
      "mail.notification.count.inbox_only": true,
      "mail.biff.alert.show_subject": true,
      "mail.biff.alert.show_sender": true,
      "mail.biff.alert.show_preview": true,
      "mail.biff.alert.preview_length": 40,
      ...defaults,
    })
  );
  const observers = new Map();
  const saved = [];

  function prefType(value) {
    if (typeof value === "boolean") return 128;
    if (typeof value === "number") return 64;
    if (typeof value === "string") return 32;
    return 0;
  }

  function has(key) {
    return store.has(key) || defaultStore.has(key);
  }

  function get(key, fallback, expected) {
    let value;
    if (store.has(key)) {
      value = store.get(key);
    } else if (defaultStore.has(key)) {
      value = defaultStore.get(key);
    } else if (fallback !== undefined) {
      return fallback;
    } else {
      throw new Error(`Missing preference ${key}`);
    }
    if (expected !== undefined && typeof value !== typeof expected) {
      if (expected === "number") return Number(value);
      if (expected === "boolean") return Boolean(value);
      return String(value);
    }
    return value;
  }

  function notify(key) {
    for (const observer of observers.get(key) || []) {
      if (typeof observer === "function") {
        observer(null, "nsPref:changed", key);
      } else if (observer && typeof observer.observe === "function") {
        observer.observe(null, "nsPref:changed", key);
      }
    }
  }

  const prefs = {
    PREF_INVALID: 0,
    PREF_STRING: 32,
    PREF_INT: 64,
    PREF_BOOL: 128,
    getBoolPref(key, fallback) {
      return Boolean(get(key, fallback));
    },
    getIntPref(key, fallback) {
      return Number(get(key, fallback));
    },
    getStringPref(key, fallback) {
      return String(get(key, fallback ?? ""));
    },
    getPrefType(key) {
      if (store.has(key)) return prefType(store.get(key));
      if (defaultStore.has(key)) return prefType(defaultStore.get(key));
      return 0;
    },
    prefHasUserValue(key) {
      return store.has(key);
    },
    setStringPref(key, value) {
      store.set(key, String(value));
      notify(key);
    },
    setBoolPref(key, value) {
      store.set(key, Boolean(value));
      notify(key);
    },
    setIntPref(key, value) {
      store.set(key, Number(value));
      notify(key);
    },
    clearUserPref(key) {
      store.delete(key);
      notify(key);
    },
    savePrefFile() {
      saved.push(store.size);
    },
    addObserver(key, observer) {
      if (!observers.has(key)) observers.set(key, new Set());
      observers.get(key).add(observer);
    },
    removeObserver(key, observer) {
      observers.get(key)?.delete(observer);
    },
    getBranch(prefix) {
      const branch = {
        _prefix: prefix,
        getBoolPref(key, fallback) {
          return prefs.getBoolPref(prefix + key, fallback);
        },
        getIntPref(key, fallback) {
          return prefs.getIntPref(prefix + key, fallback);
        },
        getStringPref(key, fallback) {
          return prefs.getStringPref(prefix + key, fallback);
        },
      };
      return branch;
    },
    _store: store,
    _defaults: defaultStore,
    _saved: saved,
    _has: has,
  };
  return prefs;
}

function createEnvironment(options = {}) {
  const config = options.config || EXAMPLE_WORK_CONFIG;
  const prefs = createPrefs(options.prefs || {});
  const fork = prefs.getBranch("before-startup");
  const observerLists = new Map();
  const published = [];
  const alerts = [];
  const sounds = [];
  const notificationSounds = [];
  const unreadUpdates = [];

  const osIntegration = {
    isInDoNotDisturbMode: false,
    onExit() {},
    updateUnreadCount(count) {
      unreadUpdates.push(count);
    },
  };

  const accounts = [];
  const allServers = [];
  let folderCounter = 0;

  const context = vm.createContext({});
  const sharedObservers = {
    addObserver(observer, topic) {
      if (!observerLists.has(topic)) observerLists.set(topic, new Set());
      observerLists.get(topic).add(observer);
    },
    removeObserver(observer, topic) {
      observerLists.get(topic)?.delete(observer);
    },
    notifyObservers(subject, topic, data) {
      for (const observer of observerLists.get(topic) || []) {
        if (typeof observer === "function") observer(subject, topic, data);
        else observer.observe(subject, topic, data);
      }
    },
    _lists: observerLists,
  };
  void fork;

  const mailServices = {
    accounts: {
      accounts,
      allServers,
      findAccountForServer(server) {
        return accounts.find(account => account.incomingServer === server);
      },
      getAccount(key) {
        return accounts.find(account => account.key === key);
      },
    },
    mailSession: {
      AddFolderListener() {},
      RemoveFolderListener() {},
    },
    headerParser: {
      makeFromDisplayAddress() {
        return [];
      },
    },
    mfn: {},
  };

  const soundService = {
    playEventSound(event) {
      sounds.push(event);
    },
  };

  const Cc = {
    "@mozilla.org/supports-PRBool;1": {
      createInstance() {
        return {
          data: false,
          QueryInterface() {
            return this;
          },
        };
      },
    },
    "@mozilla.org/messenger/osintegration;1": {
      getService() {
        return osIntegration;
      },
    },
    "@mozilla.org/sound;1": {
      getService() {
        return soundService;
      },
    },
    "@mozilla.org/alert-notification;1": {
      createInstance() {
        return function AlertNotification(data) {
          return data;
        };
      },
    },
  };
  // Components.Constructor returns a constructor function.
  const Components = {
    Constructor() {
      return function TestAlertNotification(data) {
        return data;
      };
    },
    isSuccessCode(code) {
      return code === 0;
    },
  };

  const Ci = {
    nsIFolderListener: {
      intPropertyChanged: 1,
      added: 2,
      removed: 4,
      propertyFlagChanged: 8,
      propertyChanged: 16,
    },
    nsIMsgFolder: {
      nsMsgBiffState_NewMail: 1,
      nsMsgBiffState_NoMail: 0,
      nsMsgBiffState_Unknown: 2,
    },
    nsMsgFolderFlags: MAIL_FLAGS,
    nsMsgMessageFlags: { New: 0x10000 },
    nsISupportsPRBool: {},
    nsIObserver: {},
    nsIMessengerOSIntegration: {},
    nsIAlertCallbacks: {},
    nsIMsgDatabase: {},
    nsIMsgHdr: {},
    nsIAppStartup: {},
    nsISound: { EVENT_NEW_MAIL_RECEIVED: 1 },
  };

  let serviceEvaluated = false;
  let managerEvaluated = false;
  const loadedURIs = new Set();

  const lazyModules = {
    MailNotificationService: () => {
      evaluateService();
      return context.MailNotificationService;
    },
    MailUtils: () => ({}),
    MessageArchiver: () => class {},
    NotificationSounds: () => ({
      playCustomSound(url) {
        notificationSounds.push(url);
      },
    }),
    SystemTrayBadgeManager: () => ({ getBadge: () => ({}) }),
    WinUnreadBadge: () => ({ updateUnreadCount() {} }),
    LanguageDetector: () => ({
      async detectLanguage() {
        return { confident: false };
      },
    }),
  };

  function evaluateManager() {
    if (managerEvaluated) return;
    managerEvaluated = true;
    const nativeScript = MANAGER_SOURCE.replace(/^import .*;\s*$/gm, "").replace(
      "export const MailNotificationManager",
      "this.MailNotificationManager"
    );
    vm.runInContext(nativeScript, context, { filename: "MailNotificationManager.sys.mjs" });
  }

  function evaluateService() {
    if (serviceEvaluated) return;
    serviceEvaluated = true;
    const nativeScript = SERVICE_SOURCE.replace(/^import .*;\s*$/gm, "").replace(
      "export const MailNotificationService",
      "this.MailNotificationService"
    );
    vm.runInContext(nativeScript, context, { filename: "MailNotificationService.sys.mjs" });
  }

  Object.assign(context, {
    ExtensionAPI: class {
      constructor(extension) {
        this.extension = extension;
      }
    },
    Services: {
      prefs,
      obs: sharedObservers,
      io: {
        newURI(uri) {
          const withoutScheme = uri.replace(/^[a-z]+:\/\//, "");
          return { filePath: withoutScheme.substring(withoutScheme.indexOf("/")) || "/" };
        },
      },
      strings: {
        createBundle() {
          return { formatStringFromName: () => "" };
        },
      },
      wm: {
        getMostRecentWindow() {
          return null;
        },
      },
    },
    MailServices: mailServices,
    ChromeUtils: {
      generateQI() {
        return function QueryInterface() {
          return this;
        };
      },
      importESModule(uri) {
        loadedURIs.add(uri);
        if (uri === "resource:///modules/MailNotificationService.sys.mjs") {
          evaluateService();
          return { MailNotificationService: context.MailNotificationService };
        }
        if (uri === "resource:///modules/MailNotificationManager.sys.mjs") {
          evaluateManager();
          return { MailNotificationManager: context.MailNotificationManager };
        }
        if (uri === "resource:///modules/MailServices.sys.mjs") {
          return { MailServices: mailServices };
        }
        throw new Error(`Unexpected module import in test: ${uri}`);
      },
      defineESModuleGetters(target, getters) {
        for (const [name, uri] of Object.entries(getters)) {
          const key = uri.split("/").pop().replace(/\.sys\.mjs$/, "");
          Object.defineProperty(target, name, {
            configurable: true,
            enumerable: true,
            get() {
              const getter = lazyModules[name] || lazyModules[key];
              if (!getter) {
                throw new Error(`Missing test lazy module ${name} (${uri})`);
              }
              return getter();
            },
          });
        }
      },
      defineLazyGetter(target, name, getter) {
        Object.defineProperty(target, name, {
          configurable: true,
          enumerable: true,
          get: getter,
        });
      },
    },
    Cu: {
      isESModuleLoaded(uri) {
        return loadedURIs.has(uri);
      },
    },
    Cc,
    Ci,
    Components,
    AppConstants: { platform: "linux" },
    XPCOMUtils: {
      defineLazyPreferenceGetter(target, name, pref, fallback) {
        Object.defineProperty(target, name, {
          configurable: true,
          enumerable: true,
          get() {
            return prefs.getStringPref(pref, fallback);
          },
        });
      },
    },
    Glean: {
      mail: { notificationUsedActions: {} },
    },
    Localization: class {
      formatValueSync() {
        return "";
      }
      async formatValue() {
        return "";
      }
    },
    console: {
      createInstance() {
        return {
          debug() {},
          trace() {},
          log() {},
          warn() {},
          error(error) {
            throw error;
          },
        };
      },
    },
  });

  function createDb(folder) {
    return {
      listAllKeys() {
        return Array.from(folder.messages.keys());
      },
      isRead(key) {
        const message = folder.messages.get(key);
        return !message || message.isRead;
      },
      getMsgHdrForKey(key) {
        const message = folder.messages.get(key);
        if (!message) return null;
        return {
          folder,
          isRead: !!message.isRead,
          messageId: message.messageId || "",
          dateInSeconds: message.dateInSeconds ?? 100,
          subject: message.subject || message.messageId || "",
          mime2DecodedSubject: message.subject || message.messageId || "",
          mime2DecodedAuthor: "Fixture <fixture@example.invalid>",
          getStringProperty(prop) {
            if (prop === "X-GM-MSGID") return message.gmId || "";
            if (prop === "preview") return "";
            return "";
          },
        };
      },
      getNewList() {
        return folder.newKeys.slice();
      },
      createNewHdr() {
        return {};
      },
    };
  }

  function makeFolder(parent, server, name, flags, relativePath) {
    const root = parent ? parent.server.rootFolder : null;
    const uri = parent
      ? `${parent.URI}/${name}`
      : `${ROOT_URI}`;
    void root;
    const folder = {
      URI: relativePath ? `${parent.URI}/${relativePath}` : uri,
      name,
      localizedName: name,
      flags,
      server,
      parent: parent || null,
      isServer: !parent,
      sortOrder: folderCounter++,
      children: [],
      messages: new Map(),
      newKeys: [],
      _fallbackUnread: 0,
      getNumUnread() {
        if (this._useFallbackUnread) return this._fallbackUnread;
        let count = 0;
        for (const message of this.messages.values()) {
          if (!message.isRead) count++;
        }
        return count;
      },
      getNumNewMessages() {
        return this.newKeys.length;
      },
      getFoldersWithFlags() {
        return [this, ...this.allDescendants()];
      },
      allDescendants() {
        const result = [];
        for (const child of this.children) {
          result.push(child, ...child.allDescendants());
        }
        return result;
      },
      get descendants() {
        return this.allDescendants();
      },
    };
    folder.msgDatabase = createDb(folder);
    if (parent) {
      parent.children.push(folder);
    }
    return folder;
  }

  function addAccount(key, options = {}) {
    const hostname = options.hostname || "imap.gmail.com";
    const type = options.type || "imap";
    const prettyName = options.prettyName || "Fixture Gmail";
    const identity = options.identity || "fixture@gmail.com";
    const userPart = encodeURIComponent(identity);
    const rootURI =
      options.rootURI ||
      `${type}://${userPart}@${hostname}`;
    const server = {
      key: `server-${key}`,
      type,
      hostname,
      prettyName,
      username: identity,
      performingBiff: false,
      rootFolder: null,
    };
    const root = makeFolder(null, server, "Root", 0, null);
    root.URI = rootURI;
    server.rootFolder = root;
    const account = {
      key,
      incomingServer: server,
      identities: [{ key: `id-${key}`, email: identity }],
    };
    accounts.push(account);
    allServers.push(server);
    return { account, server, root };
  }

  function addFolderRaw(parent, name, flags, relativePath) {
    const folder = makeFolder(
      parent,
      parent.server,
      name,
      flags,
      relativePath || name
    );
    return folder;
  }

  function addMessageRaw(folder, key, message = {}) {
    folder.messages.set(key, {
      messageId: message.messageId,
      gmId: message.gmId,
      isRead: !!message.isRead,
      dateInSeconds: message.dateInSeconds ?? 100,
      subject: message.subject,
    });
    return folder.messages.get(key);
  }

  let primary;
  if (!options.emptyFixture) {
    primary = addAccount("account1", {
      hostname: "imap.gmail.com",
      identity: "user@gmail.com",
      rootURI: ROOT_URI,
    });
    const root = primary.root;
    const inbox = addFolderRaw(root, "INBOX", MAIL_FLAGS.Mail | MAIL_FLAGS.Inbox, "INBOX");
    const target = addFolderRaw(root, "example-work", MAIL_FLAGS.Mail, "example-work");
    const other = addFolderRaw(root, "Other", MAIL_FLAGS.Mail, "Other");
    const subfolder = addFolderRaw(target, "sub", MAIL_FLAGS.Mail, "sub");
    const special = addFolderRaw(root, "Archives", MAIL_FLAGS.Mail | MAIL_FLAGS.Archive, "Archives");
    const virtual = addFolderRaw(root, "Virtual", MAIL_FLAGS.Mail | MAIL_FLAGS.Virtual, "Virtual");
    for (let i = 1; i <= 7; i++) addMessageRaw(inbox, i, { messageId: `inbox-${i}@example.invalid` });
    for (let i = 1; i <= 2; i++) addMessageRaw(target, i, { messageId: `work-${i}@example.invalid` });
    for (let i = 1; i <= 5; i++) addMessageRaw(other, i, { messageId: `other-${i}@example.invalid` });
    for (let i = 1; i <= 4; i++) addMessageRaw(subfolder, i, { messageId: `sub-${i}@example.invalid` });
    for (let i = 1; i <= 3; i++) addMessageRaw(special, i, { messageId: `special-${i}@example.invalid` });
    for (let i = 1; i <= 2; i++) addMessageRaw(virtual, i, { messageId: `virtual-${i}@example.invalid` });
    primary = {
      ...primary,
      inbox,
      target,
      other,
      subfolder,
      special,
      virtual,
    };
  } else {
    primary = addAccount("account1", {
      hostname: "imap.gmail.com",
      identity: "user@gmail.com",
      rootURI: ROOT_URI,
    });
  }

  const extensionCode = `(function () {\nconst installationDefaults = ${JSON.stringify(config)};\n${EXTENSION_SOURCE}\n}).call(this);\n`;
  vm.runInContext(extensionCode, context, { filename: "folder-notification-control/api.js" });

  const env = {
    context,
    prefs,
    mailServices,
    osIntegration,
    published,
    alerts,
    sounds,
    soundEvents: sounds,
    notificationSounds,
    unreadUpdates,
    accounts,
    allServers,
    primary,
    root: primary.root,
    server: primary.server,
    inbox: primary.inbox,
    target: primary.target,
    other: primary.other,
    subfolder: primary.subfolder,
    special: primary.special,
    virtual: primary.virtual,
    addAccount,
    addFolderRaw,
    addMessageRaw,
    createDb,
    makeFolder,
    addon: new context.folderNotificationControl({}),
    get service() {
      return context.MailNotificationService;
    },
    get manager() {
      return context.MailNotificationManager;
    },
    get loadedManager() {
      return managerEvaluated;
    },
    setStoredSelection(selection) {
      const value = selection === null ? null : JSON.stringify(selection);
      if (value === null) {
        prefs._store.delete(SELECTED_PREF);
      } else {
        prefs._store.set(SELECTED_PREF, value);
      }
    },
    setStoredSelectionLive(selection) {
      if (selection === null) {
        prefs.clearUserPref(SELECTED_PREF);
      } else {
        prefs.setStringPref(SELECTED_PREF, JSON.stringify(selection));
      }
    },
    setUserPref(key, value, notify = false) {
      if (notify) {
        const current = typeof value;
        if (current === "boolean") prefs.setBoolPref(key, value);
        else if (current === "number") prefs.setIntPref(key, value);
        else prefs.setStringPref(key, value);
      } else {
        prefs._store.set(key, value);
      }
    },
    clearUserPref(key, notify = false) {
      if (notify) prefs.clearUserPref(key);
      else prefs._store.delete(key);
    },
    start() {
      env.addon.onStartup();
      if (!env.service) throw new Error("Service was not loaded by startup");
      return env;
    },
    startExtension() {
      return env.start();
    },
    shutdown(appShutdown = false) {
      env.addon.onShutdown(appShutdown);
    },
    loadServiceBeforeStartup() {
      evaluateService();
      return context.MailNotificationService;
    },
    evaluateManager,
    evaluateService,
    addMessage(folder, key, message = {}) {
      const previous = folder.getNumUnread(false);
      addMessageRaw(folder, key, message);
      const next = folder.getNumUnread(false);
      env.notifyUnread(folder, previous, next);
      return folder.messages.get(key);
    },
    removeMessages(folder, keys) {
      const previous = folder.getNumUnread(false);
      for (const key of keys) folder.messages.delete(key);
      const next = folder.getNumUnread(false);
      env.notifyUnread(folder, previous, next);
    },
    markRead(folder, key, isRead = true) {
      const previous = folder.getNumUnread(false);
      const message = folder.messages.get(key);
      if (!message) throw new Error(`Unknown message ${folder.URI}#${key}`);
      message.isRead = !!isRead;
      if (isRead) {
        folder.newKeys = folder.newKeys.filter(candidate => candidate !== key);
      }
      const next = folder.getNumUnread(false);
      env.notifyUnread(folder, previous, next);
    },
    addNewMessage(folder, key, message = {}) {
      const previous = folder.getNumUnread(false);
      const created = addMessageRaw(folder, key, message);
      folder.newKeys.push(key);
      const next = folder.getNumUnread(false);
      env.notifyUnread(folder, previous, next);
      return created;
    },
    clearNewKeys(folder) {
      folder.newKeys = [];
    },
    async notifyNewMailDirect(folder) {
      if (!context.MailNotificationManager) {
        throw new Error("Manager is not loaded");
      }
      await context.MailNotificationManager._notifyNewMail(folder);
    },
    emitNewMailReceived(folder, oldValue = 0, newValue = 1) {
      if (!context.MailNotificationManager) {
        throw new Error("Manager is not loaded");
      }
      context.MailNotificationManager.onFolderIntPropertyChanged(
        folder,
        "NewMailReceived",
        oldValue,
        newValue
      );
    },
    setUnreadCount(folder, count) {
      const previous = folder.getNumUnread(false);
      const keys = Array.from(folder.messages.keys());
      const unreadKeys = keys.filter(key => !folder.messages.get(key).isRead);
      if (count < unreadKeys.length) {
        for (const key of unreadKeys.slice(count)) {
          folder.messages.get(key).isRead = true;
        }
      } else if (count > unreadKeys.length) {
        let nextKey = folder.messages.size + 1;
        while (unreadKeys.length < count) {
          let key = nextKey++;
          while (folder.messages.has(key)) key = nextKey++;
          addMessageRaw(folder, key, {
            messageId: `synthetic-${folder.URI}-${key}@example.invalid`,
          });
          unreadKeys.push(key);
        }
      }
      const next = folder.getNumUnread(false);
      env.notifyUnread(folder, previous, next);
      return next;
    },
    notifyUnread(folder, previous, next) {
      if (context.MailNotificationService) {
        context.MailNotificationService.onFolderIntPropertyChanged(
          folder,
          "TotalUnreadMessages",
          previous,
          next
        );
      }
    },
    notifyBiff(rootFolder, state = Ci.nsIMsgFolder.nsMsgBiffState_NewMail) {
      context.MailNotificationService.onFolderIntPropertyChanged(
        rootFolder,
        "BiffState",
        0,
        state
      );
    },
    observeCount() {
      const listener = {
        onCountChanged(count) {
          published.push(count);
        },
      };
      env.service.addListener(listener);
      return () => env.service.removeListener(listener);
    },
    alerts,
    sounds,
    notificationSounds,
  };
  context.__env = env;
  return env;
}

module.exports = {
  createEnvironment,
  DEFAULT_CONFIG,
  EXAMPLE_WORK_CONFIG,
  SELECTED_PREF,
  ROOT_URI,
  MAIL_FLAGS,
};
