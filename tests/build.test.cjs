"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const ROOT = path.resolve(__dirname, "..");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: "utf8",
    ...options,
  });
  return result;
}

function build(configPath, outputPath) {
  const result = run("python3", [
    "build.py",
    "--config",
    configPath,
    "--output",
    outputPath,
  ]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function inspectXpi(filePath) {
  const script = `
import base64, json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as archive:
    files = {name: base64.b64encode(archive.read(name)).decode("ascii")
             for name in archive.namelist()}
print(json.dumps(files))
`;
  const result = run("python3", ["-c", script, filePath]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const raw = JSON.parse(result.stdout);
  return Object.fromEntries(
    Object.entries(raw).map(([name, value]) => [
      name,
      Buffer.from(value, "base64").toString("utf8"),
    ])
  );
}

function sha256(filePath) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex");
}

test("generic source keeps installation identity out of reusable files", () => {
  for (const relative of [
    "extension/api.js",
    "extension/options.html",
    "extension/options.js",
    "extension/options.css",
    "extension/manifest.json",
    "extension/schema.json",
    "config/default.json",
    "build.py",
  ]) {
    const text = fs.readFileSync(path.join(ROOT, relative), "utf8");
    assert.ok(
      !/example-work/i.test(text),
      `${relative} must stay installation-independent`
    );
  }
  assert.equal(fs.existsSync(path.join(ROOT, "extension/folders.js")), false);
});

test("build is deterministic for the generic and installation presets", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fnc-build-"));
  try {
    const genericA = path.join(directory, "generic-a.xpi");
    const genericB = path.join(directory, "generic-b.xpi");
    const presetA = path.join(directory, "preset-a.xpi");
    const presetB = path.join(directory, "preset-b.xpi");
    build("config/default.json", genericA);
    build("config/default.json", genericB);
    build("config/example-work.json", presetA);
    build("config/example-work.json", presetB);

    assert.equal(sha256(genericA), sha256(genericB));
    assert.equal(sha256(presetA), sha256(presetB));
    assert.notEqual(sha256(genericA), sha256(presetA));

    const generic = inspectXpi(genericA);
    assert.deepEqual(Object.keys(generic).sort(), [
      "api.js",
      "manifest.json",
      "options.css",
      "options.html",
      "options.js",
      "schema.json",
    ]);
    const manifest = JSON.parse(generic["manifest.json"]);
    assert.equal(manifest.manifest_version, 2);
    assert.equal(manifest.name, "Folder Notification Control");
    assert.equal(manifest.version, "2.0.1");
    assert.equal(
      manifest.description,
      "Choose which mail folders trigger Thunderbird's native notifications, sounds and badge counter."
    );
    assert.equal(
      manifest.browser_specific_settings.gecko.id,
      "folder-notification-control@local.invalid"
    );
    assert.equal(manifest.options_ui.page, "options.html");
    assert.equal(manifest.options_ui.open_in_tab, true);
    assert.deepEqual(Object.keys(manifest.experiment_apis), [
      "folderNotificationControl",
    ]);
    const experimentParent =
      manifest.experiment_apis.folderNotificationControl.parent;
    assert.deepEqual(experimentParent.scopes, ["addon_parent"]);
    assert.deepEqual(experimentParent.paths, [["folderNotificationControl"]]);
    assert.deepEqual(experimentParent.events, ["startup"]);

    const schema = JSON.parse(generic["schema.json"]);
    assert.equal(schema[0].namespace, "folderNotificationControl");
    assert.deepEqual(
      schema[0].functions.map(fn => [fn.name, fn.async]),
      [
        ["getState", true],
        ["setSelectedFolders", true],
      ]
    );

    assert.match(generic["api.js"], /^\(function \(\) \{\nconst installationDefaults =/);
    assert.ok(
      generic["api.js"].includes(
        'const installationDefaults = {"defaultSelectedFolders":[]};'
      )
    );
    assert.ok(!/example-work/i.test(generic["api.js"]));
    assert.ok(!generic["api.js"].includes("folderBadgeControl"));

    const preset = inspectXpi(presetA);
    const presetDefaults = JSON.parse(
      preset["api.js"].match(
        /^\(function \(\) \{\nconst installationDefaults = (.*);\n/
      )[1]
    );
    assert.deepEqual(presetDefaults, {
      defaultSelectedFolders: [
        {
          serverType: "imap",
          hostname: "imap.gmail.com",
          path: "/example-work",
        },
      ],
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("build rejects malformed preset rules", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fnc-config-"));
  try {
    const badConfig = path.join(directory, "bad.json");
    fs.writeFileSync(
      badConfig,
      JSON.stringify({ defaultSelectedFolders: [{ serverType: "imap", typo: "x" }] })
    );
    const result = run("python3", [
      "build.py",
      "--config",
      badConfig,
      "--output",
      path.join(directory, "bad.xpi"),
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /unknown keys/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("options page is CSP-safe and exposes only folder selection controls", () => {
  const html = fs.readFileSync(path.join(ROOT, "extension/options.html"), "utf8");
  const script = fs.readFileSync(path.join(ROOT, "extension/options.js"), "utf8");
  const style = fs.readFileSync(path.join(ROOT, "extension/options.css"), "utf8");

  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html));
  assert.ok(!/\son[a-z]+\s*=/i.test(html));
  assert.ok(!/\sstyle\s*=/i.test(html));
  assert.ok(!/https?:\/\//i.test(html));
  assert.ok(!/@import|https?:\/\//i.test(style));
  assert.ok(html.includes('aria-live="polite"'));
  assert.ok(html.includes('role="status"'));
  assert.ok(/carpetas especiales/i.test(html));
  assert.ok(/no marca sus subcarpetas/i.test(html));
  assert.ok(!/show_alert|play_sound|use_system_alert/.test(html));
  assert.ok(!/show_alert|play_sound|use_system_alert/.test(script));
  assert.ok(!/\b(?:eval|innerHTML|fetch)\b/.test(script));
  assert.ok(script.includes("folderNotificationControl.getState"));
  assert.ok(script.includes("folderNotificationControl.setSelectedFolders"));
  new (require("node:vm").Script)(script, { filename: "options.js" });
});
