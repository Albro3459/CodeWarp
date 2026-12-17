// Warp's settings and keybindings for the panel live in settings.toml and keybindings.yaml in the
// extension's storage folder, in the same shape as desktop Warp's ~/.warp files. Web Warp reads and
// writes them as localStorage entries, so the page gets them from the files at startup and every
// change it makes is written back. globalState keeps a mirror of the entries, shared by every
// window: it holds the entries that aren't settings and starts the files on a machine without them.
// With host.settings_sync on (the default), VS Code Settings Sync carries the mirror to the user's
// other machines, and settings and keybindings that arrive that way are written into the files.

const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');
const TOML = require('smol-toml');

const { DEFAULTS, confirmPublicRouting } = require('./panelSettings');
const store = require('./settingsStore');

const {
  SETTINGS_MAP, KEYBINDINGS_KEY, decode, encode, getPath, setPath, holds, applyToml, withKeybindings, changedEntries,
} = store;
// Each machine keeps its own choice of whether to sync, so this one never comes from the mirror
const SETTINGS_SYNC_KEY = 'HostSettingsSync';
// Kept in the mirror next to the entries (never handed to the page): which machine last changed its
// settings or keybindings, and an id for that change. In the same globalState value, so Settings
// Sync carries both together.
const SYNC_META_KEY = '__panelwarpSync';
/** Ids of changes from other machines remembered as applied. */
const MAX_APPLIED_SYNC_IDS = 50;
// Settings the map gained after earlier versions moved settings into settings.toml. Warp declares
// them with maybe_define_setting!, which gen-settings-map.py used to skip, so the mirror kept their
// values like any other entry.
const LATER_MAPPED = [
  'AddedSubshellCommands',
  'CustomSecretRegexList',
  'EnableSSHWrapper',
  'EnableSshWarpification',
  'SshExtensionInstallModeSetting',
  'SshHostsDenylist',
  'SshTmuxDeprecationNoticePending',
  'SubshellCommandsDenylist',
  'UseSshTmuxWrapper',
];
// What the migration marker holds once settings.toml also has the LATER_MAPPED settings. Earlier
// versions leave it empty.
const MIGRATED_WITH_LATER_MAPPED = '2';

const KEYBINDINGS_HEADER = `# Warp panel keybindings (same format as desktop Warp's ~/.warp/keybindings.yaml).
# Each line maps an action to its keys, or to none to unbind it, e.g.
# "editor_view:insert_autosuggestion": tab
# "workspace:toggle_command_palette": none
# Saved edits apply to the running panel (Warp builds without live reload offer to reload it).
# Warp rewrites this file without comments when you change a keybinding in its settings.
`;

// The panel's settings with their defaults go in the header as comments, so a default that changes
// in a later version still reaches everyone who didn't set it
const panelDefaults = {};
for (const [storageKey, value] of Object.entries(DEFAULTS)) setPath(panelDefaults, SETTINGS_MAP[storageKey], value);

const HEADER = `# Warp panel settings (same format as desktop Warp's ~/.warp/settings.toml).
# Warp reads this file when the panel starts and writes your changes from its settings page here.
# Saved edits apply to the running panel (Warp builds without live reload offer to reload it).
# Only settings you've changed are listed. Removing a setting resets it to its default. Comments
# other than this header are dropped when Warp writes a change.
#
# host.settings_sync = true (the default) syncs this file's settings and your keybindings to your
# other machines through VS Code Settings Sync; set it to false to keep them on this machine. Each
# machine keeps its own host.settings_sync, and turning private routing off still asks on each one.
# host.history_sync = true also syncs your newest 500 commands (commands starting with a space are
# left out).
# [host.ai]: models are OpenRouter model ids; expanded_model = "" means fast suggestions only;
# expanded_effort is minimal, low, medium or high; recent_commands_in_context only applies while
# private_routing is on. After a failed command the fast model suggests a fix; next_command = true
# also suggests the next command after successful ones. Both, and prompt_suggestions, send command
# output, so they only run with private_routing on; local_model (e.g. an LM Studio model id) sends all of them to
# local_server instead of OpenRouter; prompt_suggestions_agent is the command an accepted suggestion starts
# (the prompt is added as its last argument). [host.keys_to_host] adds keys that go to VS Code
# instead of Warp, e.g. "cmd+k" = "workbench.action.quickOpen" (an empty command removes a
# built-in one).
#
# The panel's own settings and their defaults. To change one, copy it and its [table] line out of
# this comment.
${TOML.stringify(panelDefaults)
  .trim()
  .split('\n')
  .map((line) => `# ${line}`.trimEnd())
  .join('\n')}
`;

// The comment line that ends the header's text before the commented panel defaults
const DEFAULTS_INTRO = '# this comment.\n';

/**
 * The panel defaults commented in settings.toml text's header; null if it has none, or the header
 * or the file doesn't parse.
 */
function headerDefaults(text) {
  const intro = text.indexOf(DEFAULTS_INTRO);
  if (intro === -1) return null;
  const lines = text.slice(intro + DEFAULTS_INTRO.length).split('\n');
  const commented = [];
  for (const line of lines) {
    if (!line.startsWith('#')) break;
    commented.push(line.replace(/^# ?/, ''));
  }
  try {
    TOML.parse(text);
    return JSON.parse(JSON.stringify(TOML.parse(commented.join('\n'))));
  } catch {
    return null;
  }
}

/**
 * A panel default edited inside the header's comment (e.g. "# history_sync = true") is easy to
 * mistake for a setting. Returns the text with each one that changed since `seen` (the file as last
 * read), differs from its default, and that the file doesn't set itself, moved into the settings,
 * and the header restored; null if there's none. A header an older version wrote still shows that
 * version's defaults, which aren't edits.
 */
function promoteEditedDefaults(text, seen) {
  const block = headerDefaults(text);
  const before = headerDefaults(seen);
  if (!block || !before) return null;
  const doc = TOML.parse(text);
  const promoted = [];
  for (const [storageKey, value] of Object.entries(DEFAULTS)) {
    const tomlPath = SETTINGS_MAP[storageKey];
    const edited = getPath(block, tomlPath);
    if (edited === undefined || getPath(doc, tomlPath) !== undefined) continue;
    if (isDeepStrictEqual(edited, value) || isDeepStrictEqual(edited, getPath(before, tomlPath))) continue;
    setPath(doc, tomlPath, edited);
    promoted.push(tomlPath);
  }
  if (!promoted.length) return null;
  return { text: HEADER + '\n' + TOML.stringify(doc), promoted };
}

/** Renders the mirrored localStorage entries as settings.toml text. */
function renderToml(entries) {
  const doc = {};
  for (const [storageKey, tomlPath] of Object.entries(SETTINGS_MAP)) {
    if (!(storageKey in entries)) continue;
    // Saving the file in earlier versions stored every panel default, which would keep them from
    // changing in a later version
    if (storageKey in DEFAULTS && holds(entries[storageKey], DEFAULTS[storageKey])) continue;
    try {
      const value = decode(entries[storageKey]);
      if (value !== null) setPath(doc, tomlPath, value);
    } catch {
      // Not a setting value we can represent; leave it out of the file.
    }
  }
  return HEADER + '\n' + TOML.stringify(doc);
}

/** Writes changed localStorage entries (null for removed) into settings.toml text; returns the new text. */
const updateToml = (text, changes) => store.updateToml(text, changes, HEADER);

/** A file's text; empty when it doesn't exist, which means every setting or keybinding is default. */
function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

const isPrivateRouting = (entries) =>
  entries.HostAiPrivateRouting === undefined || decode(entries.HostAiPrivateRouting) !== false;

/** The entries Settings Sync carries between machines' files: settings and keybindings. */
function syncedEntries(entries) {
  const synced = {};
  for (const [key, value] of Object.entries(entries)) {
    if ((key in SETTINGS_MAP && key !== SETTINGS_SYNC_KEY) || key === KEYBINDINGS_KEY) synced[key] = value;
  }
  return synced;
}

/** Whether two entries hold the same value, also when their text differs (13 and 13.0). */
function sameEntry(a, b) {
  if (a === b) return true;
  try {
    return holds(a, decode(b));
  } catch {
    return false;
  }
}

class SettingsFile {
  /**
   * @param {vscode.ExtensionContext} context
   * @param {{storageKey: string, onChanged: (changes: object) => boolean,
   *   onApplied: () => Promise<void>, log: vscode.OutputChannel}} options `onChanged` hands a
   *   running Warp the changed entries, and returns false if it can't apply them without a reload
   */
  constructor(context, { storageKey, onChanged, onApplied, log }) {
    this.globalState = context.globalState;
    this.storageKey = storageKey;
    this.onChanged = onChanged;
    this.onApplied = onApplied;
    this.log = log;
    // This window's entries, the ones its page has: the mirror's, with the settings and keybindings
    // from the files once they're loaded. Each window compares the files against its own entries,
    // since the mirror is shared with windows on other machines (remote windows) and changes
    // between them in any order.
    this.state = this.mirrorEntries();
    this.pendingChanges = new Set();
    // Set while the files turn private routing off and nothing has asked about it yet
    this.routingPending = false;
    // Set while the files this window last read have private routing off, allowed on this machine
    this.routingOffHere = false;
    // settings.toml as this window last read it, to tell edits in its header comment
    this.seenSettings = '';
    const dir = context.globalStorageUri.fsPath;
    this.file = path.join(dir, 'settings.toml');
    this.keybindingsFile = path.join(dir, 'keybindings.yaml');
    // Markers kept next to the files, so they're per machine like the files
    this.migratedFile = path.join(dir, '.settings-migrated');
    // This machine's id in the mirror's sync stamp, and the changes from other machines it applied.
    // In the storage folder, so a remote window's machine (SSH, WSL, containers) has its own.
    this.syncIdFile = path.join(dir, '.settings-sync-id');
    this.syncAppliedFile = path.join(dir, '.settings-sync-applied.json');
    this.routingAllowedFile = path.join(dir, '.private-routing-off-allowed');
    context.subscriptions.push(
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.fsPath === this.file || doc.uri.fsPath === this.keybindingsFile) this.applySaved();
      }),
    );
    // Edits from any editor, and changes saved by other windows' Warp (the routing marker included)
    const watched = [this.file, this.keybindingsFile, this.routingAllowedFile].map((file) => path.basename(file));
    try {
      fs.mkdirSync(dir, { recursive: true });
      let timer;
      const watcher = fs.watch(dir, (_event, name) => {
        if (name && !watched.includes(name)) return;
        clearTimeout(timer);
        timer = setTimeout(() => this.apply(false), 100);
      });
      watcher.on('error', (error) => log.appendLine(`settings file watcher: ${error.message}`));
      context.subscriptions.push({
        dispose: () => {
          clearTimeout(timer);
          watcher.close();
        },
      });
    } catch (error) {
      log.appendLine(`can't watch the settings files: ${error.message}`);
    }
  }

  /**
   * Moves settings from the globalState mirror, where earlier versions kept them, into
   * settings.toml, once per machine. The mirror wins over an existing file, which earlier versions
   * only wrote for "Open settings file", so a file that differs is kept as settings.toml.bak. A
   * remote machine (SSH, WSL, containers) starts its files from the mirror the same way.
   */
  async migrate() {
    if (fs.existsSync(this.migratedFile)) return;
    // Another machine's choice of syncing, if the mirror came from Settings Sync, isn't this one's
    const { [SETTINGS_SYNC_KEY]: _otherMachine, ...mirror } = this.mirrorEntries();
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const replace = (file, text) => {
      const existing = read(file);
      if (existing && existing !== text) fs.copyFileSync(file, `${file}.bak`);
      fs.writeFileSync(file, text);
    };
    replace(this.file, renderToml(mirror));
    if (typeof mirror[KEYBINDINGS_KEY] === 'string') {
      replace(this.keybindingsFile, JSON.parse(mirror[KEYBINDINGS_KEY]));
    }
    const meta = this.globalState.get(this.storageKey, {})[SYNC_META_KEY];
    // Routing off in the mirror asks once on this machine: a stamped mirror can hold another
    // machine's "off", and an unstamped one (0.1.18 or earlier) can come from another machine
    // through Settings Sync too, so neither shows it was allowed here
    this.setRoutingOffAllowed(false);
    // The files now hold the mirror's settings, including any that came from another machine
    this.writeAppliedSyncIds(typeof meta?.id === 'string' ? [meta.id] : []);
    fs.writeFileSync(this.migratedFile, MIGRATED_WITH_LATER_MAPPED);
    this.log.appendLine('moved settings into settings.toml');
  }

  /**
   * Moves the LATER_MAPPED settings from the mirror into settings.toml, once per machine that
   * migrated before the map had them. Without this they'd go back to their defaults, since the file
   * doesn't set them. A value the file already sets stays.
   */
  moveLaterMapped() {
    try {
      if (fs.readFileSync(this.migratedFile, 'utf8') === MIGRATED_WITH_LATER_MAPPED) return;
      const text = read(this.file);
      const doc = TOML.parse(text);
      const mirror = this.mirrorEntries();
      const moved = {};
      for (const key of LATER_MAPPED) {
        if (key in mirror && getPath(doc, SETTINGS_MAP[key]) === undefined) moved[key] = mirror[key];
      }
      if (Object.keys(moved).length) {
        fs.writeFileSync(this.file, updateToml(text, moved));
        this.log.appendLine(`moved ${Object.keys(moved).join(', ')} into settings.toml`);
      }
      fs.writeFileSync(this.migratedFile, MIGRATED_WITH_LATER_MAPPED);
    } catch (error) {
      // E.g. settings.toml doesn't parse: sync() reports that, and this runs again once it does
      this.log.appendLine(`settings.toml: couldn't move settings from the mirror: ${error.message}`);
    }
  }

  /**
   * Reads both files into this window's entries (on top of `base` when given), and the changed
   * ones into the mirror; returns the changes (null for removed) and file errors. Private routing
   * only turns off once that's allowed on this machine: by Warp's settings page, which asks, or by
   * a sync with `confirm` set, which asks here. Until then it stays on. A file that can't be read or
   * parsed keeps its last entries while the other file still applies.
   */
  async sync(confirm, base) {
    // Until migrate() succeeds the file may be stale, and the mirror holds the settings
    if (!fs.existsSync(this.migratedFile)) {
      this.state = this.mirrorEntries();
      return { changes: {}, errors: [] };
    }
    this.moveLaterMapped();
    this.pullSynced();
    this.promoteEditedDefaults();
    let errors;
    let settingsReadable;
    const fromFiles = () => {
      errors = [];
      settingsReadable = true;
      let next;
      try {
        next = applyToml(read(this.file), base ?? this.state);
      } catch (error) {
        settingsReadable = false;
        errors.push(`settings.toml: ${error.message}`);
        next = { ...this.state };
        // A new window's entries start from the mirror, which can hold another machine's "off"
        if (unconfirmed(next)) next.HostAiPrivateRouting = encode(true);
      }
      try {
        next = withKeybindings(next, read(this.keybindingsFile));
      } catch (error) {
        errors.push(`keybindings.yaml: ${error.message}`);
      }
      return next;
    };
    const unconfirmed = (entries) => !isPrivateRouting(entries) && !fs.existsSync(this.routingAllowedFile);
    // Routing off in the mirror that this machine hasn't allowed came from another machine, and
    // this one keeps routing on until it's asked, or after it declined. Not when this window last read
    // it off itself: a window here turning it back on removes the marker before the mirror shows that
    const othersOff =
      !isPrivateRouting(this.mirrorEntries()) && !fs.existsSync(this.routingAllowedFile) && !this.routingOffHere;
    let next = fromFiles();
    if (confirm && settingsReadable && unconfirmed(next)) {
      // One dialog for every sync that asks at once
      this.confirming ??= confirmPublicRouting().finally(() => {
        this.confirming = null;
      });
      if (await this.confirming) this.setRoutingOffAllowed(true);
      // The files and this window's entries may have changed while the dialog was open
      next = fromFiles();
    }
    if (settingsReadable && isPrivateRouting(next)) this.setRoutingOffAllowed(false);
    this.routingPending = settingsReadable && !confirm && unconfirmed(next);
    const keptOn = settingsReadable && unconfirmed(next);
    if (keptOn) {
      next = { ...next, HostAiPrivateRouting: encode(true) };
      if (confirm) {
        fs.writeFileSync(this.file, updateToml(read(this.file), { HostAiPrivateRouting: encode(true) }));
        vscode.window.showInformationMessage('Warp: private routing stays on.');
      }
    }
    const changes = changedEntries(this.state, next);
    this.state = next;
    this.routingOffHere = !isPrivateRouting(next);
    for (const key of Object.keys(changes)) this.pendingChanges.add(key);
    // Routing kept on here isn't a change to send to other machines, which would turn it back on
    // where it was turned off. Neither is routing on against another machine's "off": a new window
    // starts from the mirror, so it reads a declined machine's file as turning routing on
    const { HostAiPrivateRouting: _routing, ...shared } = changes;
    const mirrorChanges = keptOn || (othersOff && isPrivateRouting(next)) ? shared : changes;
    if (Object.keys(mirrorChanges).length) await this.updateMirror(mirrorChanges);
    return { changes, errors };
  }

  /**
   * Moves panel defaults edited inside settings.toml's header comment into its settings. Only
   * edits made after this window first read the file count, so an older version's header can't
   * pin its defaults.
   */
  promoteEditedDefaults() {
    let result;
    try {
      const text = read(this.file);
      result = promoteEditedDefaults(text, this.seenSettings);
      if (result) fs.writeFileSync(this.file, result.text);
      // A file broken by an edit in progress doesn't replace the last good one, so a header edit
      // saved with an error elsewhere still applies once that's fixed
      if (headerDefaults(result?.text ?? text)) this.seenSettings = result?.text ?? text;
    } catch (error) {
      this.log.appendLine(`settings.toml: ${error.message}`);
      return;
    }
    if (!result) return;
    const names = result.promoted.join(', ');
    this.log.appendLine(`settings.toml: applied ${names} from the header comment`);
    vscode.window.showInformationMessage(
      `Warp applied ${names} from the comment in settings.toml and moved ${
        result.promoted.length === 1 ? 'it' : 'them'
      } out of the comment.`,
    );
  }

  /** Records whether private routing may be off on this machine. */
  setRoutingOffAllowed(allowed) {
    if (allowed) fs.writeFileSync(this.routingAllowedFile, '');
    else fs.rmSync(this.routingAllowedFile, { force: true });
  }

  /** The mirror's entries, without its sync stamp. */
  mirrorEntries() {
    const { [SYNC_META_KEY]: _meta, ...entries } = this.globalState.get(this.storageKey, {});
    return entries;
  }

  /**
   * With host.settings_sync on in this machine's settings.toml, writes the settings and keybindings
   * another machine put in the mirror (through VS Code Settings Sync) into the files, once per
   * change. The mirror holds one machine's whole set, so the files take it as a whole: settings it
   * leaves out go back to their defaults, and settings.toml keys the panel doesn't know stay.
   * Turning private routing off this way still asks on this machine (see sync). Only the stamp
   * decides what came from elsewhere, so a window that sees the mirror a little late can't write
   * an older value back.
   */
  pullSynced() {
    try {
      const settingsText = read(this.file);
      if (getPath(TOML.parse(settingsText), 'host.settings_sync') === false) return;
      const mirror = this.globalState.get(this.storageKey, {});
      const meta = mirror[SYNC_META_KEY];
      if (typeof meta?.id !== 'string' || meta.from === this.syncId()) return;
      const applied = this.readAppliedSyncIds();
      if (applied.includes(meta.id)) return;
      const remote = syncedEntries(mirror);
      const local = syncedEntries(withKeybindings(applyToml(settingsText, {}), read(this.keybindingsFile)));
      const changes = {};
      for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
        if (!(key in remote)) changes[key] = null;
        else if (!(key in local) || !sameEntry(local[key], remote[key])) changes[key] = remote[key];
      }
      if (KEYBINDINGS_KEY in changes) {
        const yaml = changes[KEYBINDINGS_KEY];
        fs.writeFileSync(this.keybindingsFile, yaml === null ? '' : JSON.parse(yaml));
      }
      if (Object.keys(changes).some((key) => key in SETTINGS_MAP)) {
        fs.writeFileSync(this.file, updateToml(settingsText, changes));
      }
      this.writeAppliedSyncIds([...applied, meta.id].slice(-MAX_APPLIED_SYNC_IDS));
      if (Object.keys(changes).length) {
        this.log.appendLine(`settings sync: applied ${Object.keys(changes).join(', ')} from another machine`);
      }
    } catch (error) {
      // E.g. settings.toml doesn't parse: sync() reports that, and this runs again once it does
      this.log.appendLine(`settings sync: couldn't apply another machine's settings: ${error.message}`);
    }
  }

  /** This machine's id for the mirror's sync stamp. */
  syncId() {
    try {
      return fs.readFileSync(this.syncIdFile, 'utf8').trim();
    } catch {
      const id = crypto.randomUUID();
      fs.writeFileSync(this.syncIdFile, id);
      return id;
    }
  }

  readAppliedSyncIds() {
    try {
      const ids = JSON.parse(fs.readFileSync(this.syncAppliedFile, 'utf8'));
      return Array.isArray(ids) ? ids : [];
    } catch {
      return [];
    }
  }

  writeAppliedSyncIds(ids) {
    fs.writeFileSync(this.syncAppliedFile, JSON.stringify(ids));
  }

  /**
   * Writes changed entries (null for removed) into the mirror every window shares. A change to
   * settings or keybindings stamps the mirror as this machine's; callers take in what another
   * machine synced first (pullSynced), so that isn't lost.
   */
  async updateMirror(changes) {
    const stamp = Object.keys(syncedEntries(changes)).length > 0 && fs.existsSync(this.migratedFile);
    const mirror = { ...this.globalState.get(this.storageKey, {}) };
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) delete mirror[key];
      else mirror[key] = value;
    }
    if (stamp) mirror[SYNC_META_KEY] = { from: this.syncId(), id: crypto.randomUUID() };
    await this.globalState.update(this.storageKey, mirror);
  }

  /**
   * Reads the files into this window's entries; returns the entries for the page. The entries that
   * aren't settings come from the mirror, so the page also gets the ones other windows changed. If
   * a file can't be read, the entries keep their last values.
   */
  async load() {
    try {
      const { errors } = await this.sync(false, this.mirrorEntries());
      if (errors.length) vscode.window.showErrorMessage(`Warp couldn't read its settings: ${errors.join('; ')}`);
    } catch (error) {
      vscode.window.showErrorMessage(`Warp couldn't read its settings: ${error.message}`);
    }
    // The returned snapshot applies these entries when Warp starts
    this.pendingChanges.clear();
    return this.state;
  }

  /** Saves changed localStorage entries (null for removed) from the page. */
  async save(changes) {
    const next = { ...this.state };
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) delete next[key];
      else next[key] = value;
      this.pendingChanges.delete(key);
    }
    this.state = next;
    // The files before the mirror's await, so a watcher sync in between can't read the old file
    // against the new entries
    if (fs.existsSync(this.migratedFile)) {
      // Another machine's synced settings go into the files first, so this change lands on top of
      // them (the watcher hands the rest to the page)
      this.pullSynced();
      try {
        // Warp's settings page asks before it turns private routing off. Allowing it is recorded
        // after the file, so another window that read the old file can't remove it (the watcher
        // picks it up). Turning routing on is recorded first, so a failed write can't leave off
        // allowed.
        const routingOn = 'HostAiPrivateRouting' in changes ? isPrivateRouting(next) : null;
        if (routingOn === true) {
          this.setRoutingOffAllowed(false);
          this.routingOffHere = false;
        }
        // Keybindings first, so a syntax error in settings.toml can't hold them back
        if (changes[KEYBINDINGS_KEY] === null) {
          fs.writeFileSync(this.keybindingsFile, '');
        } else if (typeof changes[KEYBINDINGS_KEY] === 'string') {
          fs.writeFileSync(this.keybindingsFile, JSON.parse(changes[KEYBINDINGS_KEY]));
        }
        if (Object.keys(changes).some((key) => key in SETTINGS_MAP)) {
          fs.writeFileSync(this.file, updateToml(read(this.file), changes));
        }
        if (routingOn === false) {
          this.setRoutingOffAllowed(true);
          // Off because this window turned it off, as if it had read the file (see sync)
          this.routingOffHere = true;
        }
      } catch (error) {
        // E.g. a syntax error from an edit in progress. The file still wins the next time it's read.
        vscode.window.showErrorMessage(
          `Warp couldn't save your change, so it lasts until the settings file is read again: ${error.message}`,
        );
      }
    }
    await this.updateMirror(changes);
  }

  open() {
    return this.show(this.file, () => renderToml(this.state));
  }

  openKeybindings() {
    return this.show(this.keybindingsFile, () => KEYBINDINGS_HEADER);
  }

  async show(file, initialText) {
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, initialText());
    }
    const doc = await vscode.workspace.openTextDocument(file);
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  /** A settings or keybindings file saved in a VS Code editor; the watcher may have synced it first. */
  async applySaved() {
    try {
      const result = await this.sync(true);
      if (result.errors.length) {
        vscode.window.showErrorMessage(`Warp couldn't apply the file: ${result.errors.join('; ')}`);
      }
    } catch (error) {
      vscode.window.showErrorMessage(`Warp couldn't apply the file: ${error.message}`);
      return;
    }
    this.log.appendLine('applied a saved settings file');
    if (this.notify() || !this.pendingChanges.size) return;
    const choice = await vscode.window.showInformationMessage(
      'Warp settings saved. Reload the Warp panel to apply them? This restarts its shell sessions.',
      'Reload now',
      'Later',
    );
    if (choice === 'Reload now') await this.onApplied();
  }

  /** Asks about turning private routing off when the files did that while nothing could ask (startup, another editor). */
  confirmRouting() {
    if (this.routingPending) this.apply(true);
  }

  /** A newer Warp save can finish while sync waits for the mirror; only send current values. */
  notify() {
    const current = {};
    for (const key of this.pendingChanges) current[key] = this.state[key] ?? null;
    if (!this.onChanged(current)) return false;
    this.pendingChanges.clear();
    return true;
  }

  /** Hands the running panel what changed in the files. */
  async apply(confirm) {
    try {
      const { errors } = await this.sync(confirm);
      for (const error of errors) this.log.appendLine(`settings files: ${error}`);
      if (this.pendingChanges.size) this.notify();
    } catch (error) {
      // E.g. a syntax error in an edit in progress; saving it in VS Code shows the error
      this.log.appendLine(`settings files: ${error.message}`);
    }
  }
}

module.exports = { SettingsFile, renderToml, applyToml, updateToml, promoteEditedDefaults };
