const REPORT_MARKER = "OVERDRIVE_UPDATES ";
const SCRIPT_PATH = "overdrive/plugins/gradle-updates/gradle/updates.init.gradle";
const GRADLE_TIMEOUT_SECONDS = 600;
const CHANGES = ["patch", "minor", "major"];
const LEVELS = [...CHANGES, "auto"];
const ALL_BUILDS = "*";
const ALREADY_FAILS = "The build already fails without the updates, so none was written.";
const onWindows = navigator.userAgent.includes("Windows");
const onMac = navigator.userAgent.includes("Mac");

const element = (id) => document.getElementById(id);
const content = element("content");
const checkButton = element("check");
const applyButton = element("apply");
const delegateButton = element("delegate");
const notice = element("notice");

let selectedTask = null;
let target = null;
let build = "";
let level = "major";
let showCount = 0;
let delegating = false;
// What each build shows, so that a check goes on while another task is on screen.
const states = new Map();

function create(tag, className, ...children) {
  const created = document.createElement(tag);
  if (className) created.className = className;
  created.append(...children);
  return created;
}

function button(text, className, action) {
  const created = create("button", className, text);
  created.type = "button";
  created.addEventListener("click", action);
  return created;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

// Finding the builds

async function scriptFile() {
  const saved = await overdrive.storage.get("applicationData");
  if (saved) return `${saved}/${SCRIPT_PATH}`;
  const unixFolder = onMac
    ? '"$HOME/Library/Application Support"'
    : '"${XDG_CONFIG_HOME:-$HOME/.config}"';
  const result = onWindows
    ? await overdrive.process.run("cmd", ["/c", "echo %APPDATA%"])
    : await overdrive.process.run("sh", ["-c", `echo ${unixFolder}`]);
  const found = result.standardOutput.trim().replaceAll("\\", "/");
  if (result.exitCode !== 0 || !found) {
    throw new Error("The folder of the plugins was not found.");
  }
  await overdrive.storage.set("applicationData", found);
  return `${found}/${SCRIPT_PATH}`;
}

const buildFolder = (wrapper) => wrapper.replace(/\/?gradlew$/, "");

async function runScript(windowsScript, unixScript, unixArguments) {
  const result = onWindows
    ? await overdrive.process.run("powershell", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; ${windowsScript}`,
      ])
    : await overdrive.process.run("sh", ["-c", `set -e; ${unixScript}`, "sh", ...unixArguments]);
  if (result.exitCode !== 0) throw new Error(result.standardError.trim() || "A command failed.");
  return result.standardOutput.trim();
}

const quoted = (path) => `'${path.replaceAll("'", "''")}'`;

async function scanFolder(folder) {
  const output = await runScript(
    `Set-Location -LiteralPath ${quoted(folder)}; Resolve-Path -Relative gradlew, */gradlew, */*/gradlew -ErrorAction SilentlyContinue; exit 0`,
    'cd "$1"; for f in gradlew */gradlew */*/gradlew; do if [ -f "$f" ]; then echo "$f"; fi; done',
    [folder],
  );
  return output
    .split("\n")
    .map((line) => line.trim().replaceAll("\\", "/").replace(/^\.\//, ""))
    .filter(Boolean)
    .map(buildFolder);
}

async function findBuilds(folder) {
  const result = await overdrive.process.run(
    "git",
    ["-c", "core.quotepath=off", "ls-files", "--cached", "--others", "--exclude-standard", "--", "gradlew", "*/gradlew"],
    { directory: folder },
  );
  // The folder may not be a git repository.
  if (result.exitCode !== 0) return scanFolder(folder);
  return result.standardOutput
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map(buildFolder);
}

// Running Gradle

async function runWrapper(directory, gradleArguments) {
  const options = { directory, timeoutSeconds: GRADLE_TIMEOUT_SECONDS };
  const result = onWindows
    ? await overdrive.process.run(`${directory}/gradlew.bat`.replaceAll("/", "\\"), gradleArguments, options)
    : await overdrive.process.run("sh", ["./gradlew", ...gradleArguments], options);
  if (result.timedOut) throw new Error("Gradle took more than ten minutes.");
  return result;
}

const failureOf = (result, otherwise) => result.standardError.trim() || result.standardOutput.trim() || otherwise;

async function runGradle(directory, gradleTask, properties) {
  const script = await scriptFile();
  const result = await runWrapper(directory, ["-q", "-I", script, gradleTask, "-PupdateFormat=json", ...properties]);
  const line = result.standardOutput.split("\n").find((text) => text.startsWith(REPORT_MARKER));
  if (result.exitCode !== 0 || !line) throw new Error(failureOf(result, "Gradle gave no report."));
  return JSON.parse(line.slice(REPORT_MARKER.length));
}

function writeUpdates(directory, updates, largest) {
  const modules = new Set(updates.map((update) => update.modules[0]));
  return runGradle(directory, "applyUpdates", [`-PupdateLevel=${largest}`, `-PupdateOnly=${[...modules].join(",")}`]);
}

// Copies made outside Gradle, which no longer starts when an update breaks it.
async function saveFiles(paths) {
  const backup = await runScript(
    `$folder = Join-Path ([IO.Path]::GetTempPath()) ('gradle-updates-' + [Guid]::NewGuid()); $null = New-Item -ItemType Directory $folder; ${paths
      .map((path, index) => `Copy-Item -LiteralPath ${quoted(path)} (Join-Path $folder ${index})`)
      .join("; ")}; $folder`,
    'folder=$(mktemp -d); i=0; for f; do cp "$f" "$folder/$i"; i=$((i+1)); done; echo "$folder"',
    paths,
  );
  return { backup, paths };
}

async function restoreFiles({ backup, paths }) {
  try {
    await runScript(
      paths
        .map((path, index) => `Copy-Item -Force -LiteralPath (Join-Path ${quoted(backup)} ${index}) ${quoted(path)}`)
        .join("; "),
      'folder=$1; shift; i=0; for f; do cp "$folder/$i" "$f"; i=$((i+1)); done',
      [backup, ...paths],
    );
  } catch (error) {
    throw new Error(`The build files could not be restored; their copies are in ${backup}.\n${error.message}`);
  }
}

function deleteCopies({ backup }) {
  return runScript(`Remove-Item -Recurse -Force -LiteralPath ${quoted(backup)}`, 'rm -rf -- "$1"', [backup]).catch(
    (error) => console.warn("Gradle updates: the copies were not deleted.", error.message),
  );
}

// Returns why the build fails, or nothing when it passes.
async function buildFailure(directory, testable) {
  const result = await runWrapper(directory, ["-q", "classes", "testClasses", ...(testable ? ["test"] : [])]);
  return result.exitCode === 0 ? undefined : failureOf(result, "The build failed.");
}

// Writes every update at once, then halves the ones that fail until the breaking ones are alone.
async function writeTested(directory, updates, testable, progress) {
  const written = [];
  const leftOut = [];
  const verb = testable ? "Testing" : "Compiling";
  const groups = [];
  for (const update of updates) {
    if (!groups.some((group) => group.has(update))) groups.push(withLinked([update], updates));
  }
  const isMajor = (group) => [...group].some(({ change }) => change === "major");
  groups.sort((left, right) => isMajor(left) - isMajor(right));

  const attempt = async (tried) => {
    const triedUpdates = tried.flatMap((group) => [...group]);
    const saved = await saveFiles([...new Set(triedUpdates.map(({ file }) => `${directory}/${file}`))]);
    let failure;
    try {
      progress(`Writing ${plural(triedUpdates.length, "update")}`);
      const applied = await writeUpdates(directory, triedUpdates, "major");
      progress(`${verb} ${plural(triedUpdates.length, "update")}`);
      failure = await buildFailure(directory, testable);
      if (!failure) written.push(...applied.updates);
    } catch (error) {
      await restoreFiles(saved);
      await deleteCopies(saved);
      throw error;
    }
    if (failure) await restoreFiles(saved);
    await deleteCopies(saved);
    return failure;
  };
  const isolate = async (tried, failure) => {
    if (tried.length === 1) {
      leftOut.push(...[...tried[0]].map((update) => ({ ...update, reason: failure })));
      return;
    }
    const middle = Math.ceil(tried.length / 2);
    for (const half of [tried.slice(0, middle), tried.slice(middle)]) {
      const halfFailure = await attempt(half);
      if (halfFailure) await isolate(half, halfFailure);
    }
  };

  let problem;
  try {
    const failure = await attempt(groups);
    if (failure) {
      progress(`${verb} without the updates`);
      const before = await buildFailure(directory, testable);
      if (before) problem = `${ALREADY_FAILS}\n${before}`;
      else await isolate(groups, failure);
    }
  } catch (error) {
    problem = error.message;
  }
  return { written, leftOut, problem };
}

const stateKey = () => `${target.folder}|${build}`;

function currentState() {
  const state = target ? states.get(stateKey()) : undefined;
  // The level may have changed while another build was on screen.
  return state?.phase === "report" && state.level !== level ? undefined : state;
}

const directoryOf = (folder, path) => (path ? `${folder}/${path}` : folder);

async function run(title, retry, work) {
  const key = stateKey();
  if (states.get(key)?.phase === "running") return;
  const running = { phase: "running", title, build, startedAt: Date.now() };
  const shown = () => target && stateKey() === key;
  const progress = (text) => {
    running.title = text;
    if (shown()) render();
  };
  states.set(key, running);
  say("");
  render();
  try {
    states.set(key, await work(progress));
  } catch (error) {
    states.set(key, { phase: "failed", error: error.message, retry });
  }
  if (shown()) render();
}

function check() {
  const { folder, builds } = target;
  const checked = build === ALL_BUILDS ? builds : [build];
  const several = checked.length > 1;
  const wanted = level;
  return run("Looking for newer versions", check, async (progress) => {
    const report = { updates: [], skipped: [], unresolved: [], problems: [], testable: {} };
    for (const path of checked) {
      if (several) progress(`Looking for newer versions in ${path || "root"}`);
      const prefix = several && path ? `${path}/` : "";
      try {
        const found = await runGradle(directoryOf(folder, path), "checkUpdates", [
          `-PupdateLevel=${wanted === "auto" ? "major" : wanted}`,
        ]);
        report.testable[path] = found.testable;
        report.updates.push(...found.updates.map((update) => ({ ...update, build: path, shownFile: prefix + update.file })));
        for (const list of ["skipped", "unresolved"]) {
          report[list].push(...found[list].map((item) => ({ ...item, build: several ? path || "root" : "" })));
        }
      } catch (error) {
        if (!several) throw error;
        report.problems.push({ build: path || "root", reason: error.message });
      }
    }
    if (report.problems.length === checked.length) {
      throw new Error(report.problems.map((problem) => `${problem.build}:\n${problem.reason}`).join("\n\n"));
    }
    const unwanted = withLinked(
      report.updates.filter(({ change }) => wanted !== "auto" && change === "major"),
      report.updates,
    );
    const chosen = new Set(report.updates.filter((update) => !unwanted.has(update)));
    return { phase: "report", level: wanted, report, chosen };
  });
}

function apply() {
  const { report, chosen, level: wanted } = currentState();
  const { folder } = target;
  const tested = wanted === "auto";
  const builds = [...new Set([...chosen].map((update) => update.build))];
  const several = builds.length > 1;
  return run("Writing the new versions", check, async (progress) => {
    const result = { phase: "applied", count: 0, leftOut: [], problems: [], compiled: [], tested };
    for (const path of builds) {
      const name = path || "root";
      const directory = directoryOf(folder, path);
      const updates = [...chosen].filter((update) => update.build === path);
      const step = (text) => progress(several ? `${name}: ${text}` : text);
      if (tested) {
        const { written, leftOut, problem } = await writeTested(directory, updates, report.testable[path], step);
        result.count += written.length;
        result.leftOut.push(...leftOut);
        if (problem) result.problems.push({ build: name, reason: problem });
        if (!report.testable[path]) result.compiled.push(name);
      } else {
        try {
          result.count += (await writeUpdates(directory, updates, wanted)).updates.length;
        } catch (error) {
          if (!several) throw error;
          result.problems.push({ build: name, reason: error.message });
        }
      }
    }
    return result;
  });
}

// A project opened without an agent has no provider: the one used last is taken.
async function providerFor({ projectId, providerIdentifier }) {
  if (providerIdentifier) return providerIdentifier;
  const tasks = ((await overdrive.tasks.list()) ?? [])
    .filter((task) => task.providerIdentifier)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const found = tasks.find((task) => task.projectId === projectId) ?? tasks[0];
  if (!found) throw new Error("Start a task with an agent first, so that the plugin knows which one to use.");
  return found.providerIdentifier;
}

async function delegate() {
  if (delegating) return;
  const shown = target;
  const paths = build === ALL_BUILDS ? shown.builds : [build];
  const where = paths.map((path) => (path ? `the \`${path}\` folder` : "the root folder")).join(" and ");
  const largest = level === "auto" ? "major" : level;
  delegating = true;
  say("Creating the task…");
  render();
  try {
    const script = await scriptFile();
    await overdrive.tasks.create({
      projectId: shown.projectId,
      providerIdentifier: await providerFor(shown),
      title: "Update the Gradle dependencies",
      prompt: [
        `Update the Gradle dependencies of the Gradle builds in ${where}, up to ${largest} versions.`,
        `From each such folder, list the updates with \`./gradlew -q -I "${script}" checkUpdates "-PupdateLevel=${largest}"\`.`,
        'The task `applyUpdates` writes them; `"-PupdateOnly=group:name,plugin.id"` and `"-PupdateExclude=..."` choose modules, and the wrapper is called `gradle`.',
        "Apply the patch and minor updates first, then build and run the unit tests; only compile the tests that call a running application. Then apply each major update on its own and build again; leave it out if it needs more than a small fix.",
        "Never change a version frozen by a comment such as NE PAS METTRE A JOUR.",
        "Finish with what was updated, what was left out and why. Do not commit or push unless asked.",
      ].join("\n"),
    });
    say(`An agent started on ${shown.name}, in a new task.`);
  } catch (error) {
    say(error.message);
  } finally {
    delegating = false;
    render();
  }
}

// Showing

function say(text) {
  notice.textContent = text;
  notice.hidden = !text;
}

function showMessage(title, text, ...more) {
  const heading = create("h2", "", title);
  heading.setAttribute("role", "status");
  const message = create("div", "message", heading);
  if (text) message.append(create("p", "", text));
  message.append(...more);
  content.replaceChildren(message);
  return message;
}

function segments(container, values, selected, describe, disabled, choose) {
  const focused = [...container.children].indexOf(document.activeElement);
  container.replaceChildren(
    ...values.map((value) => {
      const { label, title } = describe(value);
      const segment = button(label, "", () => value !== selected && choose(value));
      segment.title = title;
      segment.disabled = disabled;
      segment.setAttribute("aria-pressed", String(value === selected));
      return segment;
    }),
  );
  container.children[focused]?.focus();
}

function renderHeader(running) {
  element("header").hidden = false;
  element("project").textContent = target.name;
  element("branch").textContent = target.detail;
  element("branch").title = target.folder;
  checkButton.disabled = running;
  const builds = element("builds");
  builds.hidden = target.builds.length < 2;
  segments(
    builds,
    [ALL_BUILDS, ...target.builds],
    build,
    (path) =>
      path === ALL_BUILDS
        ? { label: "All", title: `Every Gradle build: ${target.builds.map((each) => each || "root").join(", ")}` }
        : { label: path || "root", title: `Gradle build in ${path || "the root folder"}` },
    running,
    (path) => {
      build = path;
      say("");
      render();
    },
  );
  segments(
    element("levels"),
    LEVELS,
    level,
    (value) => ({
      label: value[0].toUpperCase() + value.slice(1),
      title: {
        patch: "Patch versions only",
        auto: "Every version, tested: the updates that break the build are left out",
      }[value] ?? `Up to ${value} versions`,
    }),
    running,
    (value) => {
      const hadReport = currentState()?.phase === "report";
      level = value;
      overdrive.storage.set("level", value).catch(() => {});
      if (hadReport) check();
      else render();
    },
  );
}

function updateRow(update, toggle) {
  const checkbox = create("input");
  checkbox.type = "checkbox";
  checkbox.addEventListener("change", () => toggle([update], checkbox.checked));
  const versions = create("span", "versions", `${update.current} → `, create("strong", "", update.latest));
  const text = create(
    "span",
    "text",
    create("span", "name", update.modules[0]),
    create("span", "meta", versions, ` · ${update.shownFile}:${update.line}`),
  );
  const others = update.modules.slice(1);
  if (others.length > 0) text.append(create("span", "meta", `Also ${others.join(", ")}`));
  return { checkbox, row: create("li", "", create("label", "row", checkbox, text)) };
}

function updateGroup(change, updates, chosen, toggle) {
  const all = create("input");
  all.type = "checkbox";
  all.addEventListener("change", () => toggle(updates, all.checked));
  const rows = updates.map((update) => updateRow(update, toggle));
  const title = create(
    "label",
    "group-title",
    all,
    create("span", "label", change[0].toUpperCase() + change.slice(1)),
    create("span", "count", String(updates.length)),
  );
  return {
    section: create("section", `group ${change}`, title, create("ul", "list", ...rows.map(({ row }) => row))),
    refresh() {
      const count = updates.filter((update) => chosen.has(update)).length;
      all.checked = count === updates.length;
      all.indeterminate = count > 0 && count < updates.length;
      rows.forEach(({ checkbox }, index) => (checkbox.checked = chosen.has(updates[index])));
    },
  };
}

// Gradle is given modules, not lines: the updates sharing one are applied together.
function withLinked(changed, updates) {
  const linked = new Set(changed);
  for (const update of linked) {
    updates
      .filter((other) => other.build === update.build && other.modules.some((module) => update.modules.includes(module)))
      .forEach((other) => linked.add(other));
  }
  return linked;
}

function reasonRow(name, version, reason) {
  const text = create("span", "text", create("span", "name", name));
  if (version) text.append(create("span", "versions", version));
  text.append(create("span", "meta", summaryOf(reason)));
  text.title = reason;
  return create("li", "row", text);
}

function reasonGroup(title, rows) {
  if (rows.length === 0) return [];
  return [create("section", "group", create("h2", "group-title", title), create("ul", "list", ...rows))];
}

const problemRows = (problems) => problems.map(({ build: name, reason }) => reasonRow(name, "", reason));

function skippedList({ skipped, unresolved, problems }) {
  const left = [...skipped, ...unresolved];
  const rows = left.map((item) =>
    reasonRow(item.module, item.build ? `${item.current} · ${item.build}` : item.current, item.reason),
  );
  const failed = reasonGroup("Could not be checked", problemRows(problems));
  if (rows.length === 0) return failed;
  return [
    ...failed,
    create("details", "", create("summary", "", `${left.length} skipped or not found`), create("ul", "list", ...rows)),
  ];
}

function renderReport({ report, chosen, level: wanted }) {
  const left = skippedList(report);
  if (report.updates.length === 0) {
    const text = ["major", "auto"].includes(wanted) ? "" : `No newer version up to ${wanted}.`;
    showMessage("Everything is up to date", text);
    content.append(...left);
    return;
  }
  const toggle = (changed, checked) => {
    for (const update of withLinked(changed, report.updates)) {
      if (checked) chosen.add(update);
      else chosen.delete(update);
    }
    refresh();
  };
  const groups = CHANGES.map((change) => [change, report.updates.filter((update) => update.change === change)])
    .filter(([, updates]) => updates.length > 0)
    .map(([change, updates]) => updateGroup(change, updates, chosen, toggle));
  const refresh = () => {
    groups.forEach((group) => group.refresh());
    renderFooter();
  };
  content.replaceChildren(...groups.map(({ section }) => section), ...left);
  refresh();
}

function renderFooter() {
  const state = currentState();
  const count = state?.chosen?.size ?? 0;
  const hasUpdates = state?.phase === "report" && state.report.updates.length > 0;
  element("footer").hidden = !target || (!hasUpdates && notice.hidden);
  applyButton.hidden = delegateButton.hidden = !hasUpdates;
  applyButton.disabled = count === 0;
  applyButton.textContent = `${state?.level === "auto" ? "Apply and test" : "Apply"}${count === 0 ? "" : ` ${plural(count, "update")}`}`;
  delegateButton.disabled = delegating;
}

// Gradle buries the cause of a failure in a page of advice.
function summaryOf(error) {
  const compilation = error.match(/[^\\/\r\n]*: (?:error|erreur): .+/)?.[0].trim();
  const cause = error.match(/\* What went wrong:\s*\r?\n([^\r\n]+)/)?.[1];
  const [first] = error.split("\n");
  const found = compilation ?? cause ?? first;
  return first.startsWith(ALREADY_FAILS) && found !== first ? `${first} ${found}` : found;
}

function showFailure({ error, retry }) {
  const long = error.includes("\n") || error.length > 200;
  showMessage(
    "Gradle could not finish",
    long ? summaryOf(error).slice(0, 300) : error,
    ...(long ? [create("pre", "", error)] : []),
    create("div", "actions", button("Try again", "button primary", retry)),
  );
}

function showApplied({ count, leftOut, problems, compiled, tested }, agentButton) {
  const compiledText = `${compiled.join(", ")}: compiled only, as ${compiled.length > 1 ? "their" : "its"} tests call a running application.`;
  let text = "Build and test the project before you commit.";
  if (tested) text = count > 0 ? "Each build passes with its updates." : "";
  if (tested && count > 0 && compiled.length > 0) text += ` ${compiledText}`;
  const actions = create("div", "actions", button("Check again", "button", check));
  if (leftOut.length > 0) actions.prepend(agentButton);
  const details = [
    ...reasonGroup("Not finished", problemRows(problems)),
    ...reasonGroup(
      "Left out, as they break the build",
      leftOut.map((update) =>
        reasonRow(update.modules.join(", "), `${update.current} → ${update.latest} · ${update.shownFile}`, update.reason),
      ),
    ),
  ];
  const message = showMessage(count === 0 ? "No update written" : `${plural(count, "update")} written`, text, actions);
  if (details.length > 0) {
    message.classList.add("short");
    content.append(...details);
  }
}

function render() {
  if (!target) {
    element("header").hidden = element("footer").hidden = true;
    return;
  }
  const state = currentState();
  renderHeader(state?.phase === "running");
  renderFooter();
  const agentButton = button("Give to an agent", "button", delegate);
  agentButton.disabled = delegating;
  if (!state) {
    showMessage(
      "Check the dependencies",
      level === "auto"
        ? "Finds every newer version, then builds and runs the unit tests to leave out the ones that break something."
        : `Finds newer versions of the dependencies, plugins and wrapper, ${level === "patch" ? "patches only" : `up to ${level} versions`}.`,
      create("div", "actions", agentButton, button("Check for updates", "button primary", check)),
    );
  } else if (state.phase === "running") {
    const elapsed = create("p", "");
    elapsed.id = "elapsed";
    showMessage(state.title, "", elapsed).prepend(create("div", "spinner"));
    showElapsed();
  } else if (state.phase === "report") {
    renderReport(state);
  } else if (state.phase === "applied") {
    showApplied(state, agentButton);
  } else {
    showFailure(state);
  }
}

function showElapsed() {
  const elapsed = element("elapsed");
  const startedAt = currentState()?.startedAt;
  if (!elapsed || !startedAt) return;
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  elapsed.textContent = `${seconds < 60 ? "" : `${Math.floor(seconds / 60)} min `}${seconds % 60} s · Gradle can take several minutes`;
}

function choose(candidate) {
  target = candidate;
  const options = candidate.builds.length > 1 ? [ALL_BUILDS, ...candidate.builds] : candidate.builds;
  build = options.find((path) => states.get(`${candidate.folder}|${path}`)?.phase === "running") ?? candidate.builds[0];
  say("");
  render();
  content.scrollTop = 0;
}

async function showSelection() {
  const shown = ++showCount;
  const stale = () => shown !== showCount;
  const task = selectedTask;
  target = null;
  render();
  showMessage("Looking for Gradle builds").prepend(create("div", "spinner"));
  try {
    const projects = (await overdrive.projects.list()) ?? [];
    const project = projects.find(({ id }) => id === task?.projectId);
    const folder = task?.worktreePath || project?.path;
    const builds = folder ? await findBuilds(folder) : [];
    if (stale()) return;
    if (builds.length > 0) {
      choose({
        projectId: task.projectId,
        providerIdentifier: task.providerIdentifier,
        name: project?.name ?? task.title,
        detail: task.branch || task.title,
        folder,
        builds,
      });
      return;
    }
    showMessage(
      "No Gradle project detected",
      task ? `${project?.name ?? task.title} has no Gradle wrapper (gradlew).` : "Select a task of a Gradle project.",
    );
  } catch (error) {
    if (stale()) return;
    showMessage(
      "The builds could not be listed",
      error.message,
      create("div", "actions", button("Try again", "button primary", showSelection)),
    );
  }
}

checkButton.append(icon("refresh"));
checkButton.addEventListener("click", check);
applyButton.addEventListener("click", apply);
delegateButton.addEventListener("click", delegate);
setInterval(showElapsed, 1000);

async function start() {
  await overdrive.ready();
  const saved = await overdrive.storage.get("level");
  if (LEVELS.includes(saved)) level = saved;
  selectedTask = await overdrive.tasks.selected();
  overdrive.on("task.selected", (task) => {
    // The event also comes when only the state of the task changed.
    const changed = task?.id !== selectedTask?.id;
    selectedTask = task;
    if (changed) showSelection();
  });
  await showSelection();
}

start().catch((error) => showMessage("The panel could not start", error.message));
