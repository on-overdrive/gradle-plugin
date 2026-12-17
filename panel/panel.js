const REPORT_MARKER = "OVERDRIVE_UPDATES ";
const SCRIPT_PATH = "overdrive/plugins/gradle-updates/gradle/updates.init.gradle";
const GRADLE_TIMEOUT_SECONDS = 600;
const LEVELS = ["patch", "minor", "major"];
const onWindows = navigator.userAgent.includes("Windows");
const onMac = navigator.userAgent.includes("Mac");

const element = (id) => document.getElementById(id);
const content = element("content");
const checkButton = element("check");
const applyButton = element("apply");
const delegateButton = element("delegate");
const backButton = element("back");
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

// One process for every folder: the user may have to allow each one.
async function scanFolders(folders) {
  const found = folders.map(() => []);
  if (folders.length === 0) return found;
  let result;
  if (onWindows) {
    const paths = folders.map((path) => `'${path.replaceAll("'", "''")}'`).join(",");
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false",
      "$index = 0",
      `foreach ($path in @(${paths})) { if (Test-Path -LiteralPath $path) { Set-Location -LiteralPath $path; Resolve-Path -Relative gradlew, */gradlew, */*/gradlew | ForEach-Object { "$index|$_" } }; $index++ }`,
      "exit 0",
    ].join("; ");
    result = await overdrive.process.run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script]);
  } else {
    const script =
      'i=0; for p; do for f in "$p"/gradlew "$p"/*/gradlew "$p"/*/*/gradlew; do [ -f "$f" ] && echo "$i|${f#"$p"/}"; done; i=$((i+1)); done; exit 0';
    result = await overdrive.process.run("sh", ["-c", script, "sh", ...folders]);
  }
  for (const line of result.standardOutput.split("\n")) {
    const [, index, path] = line.trim().match(/^(\d+)\|(.+)$/) ?? [];
    if (path) found[index].push(buildFolder(path.replaceAll("\\", "/").replace(/^\.\//, "")));
  }
  return found;
}

async function findBuilds(folder) {
  const result = await overdrive.process.run(
    "git",
    ["-c", "core.quotepath=off", "ls-files", "--cached", "--others", "--exclude-standard", "--", "gradlew", "*/gradlew"],
    { directory: folder },
  );
  // The folder may not be a git repository.
  if (result.exitCode !== 0) return (await scanFolders([folder]))[0];
  return result.standardOutput
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map(buildFolder);
}

async function findGradleProjects(projects, exceptId) {
  const visible = projects.filter(({ id, hidden, path }) => !hidden && path && id !== exceptId);
  const builds = await scanFolders(visible.map(({ path }) => path));
  return visible
    .map((project, index) => ({
      projectId: project.id,
      name: project.name,
      detail: "Main folder of the project",
      folder: project.path,
      builds: builds[index],
    }))
    .filter((candidate) => candidate.builds.length > 0);
}

// Running Gradle

async function runGradle(folder, gradleBuild, gradleTask, properties) {
  const directory = gradleBuild ? `${folder}/${gradleBuild}` : folder;
  const gradleArguments = ["-q", "-I", await scriptFile(), gradleTask, "-PupdateFormat=json", ...properties];
  const options = { directory, timeoutSeconds: GRADLE_TIMEOUT_SECONDS };
  const result = onWindows
    ? await overdrive.process.run(`${directory}/gradlew.bat`.replaceAll("/", "\\"), gradleArguments, options)
    : await overdrive.process.run("sh", ["./gradlew", ...gradleArguments], options);
  if (result.timedOut) throw new Error("Gradle took more than ten minutes.");
  const line = result.standardOutput.split("\n").find((text) => text.startsWith(REPORT_MARKER));
  if (result.exitCode !== 0 || !line) {
    throw new Error(result.standardError.trim() || result.standardOutput.trim() || "Gradle gave no report.");
  }
  return JSON.parse(line.slice(REPORT_MARKER.length));
}

const stateKey = () => `${target.folder}|${build}`;

function currentState() {
  const state = target ? states.get(stateKey()) : undefined;
  // The level may have changed while another build was on screen.
  return state?.phase === "report" && state.report.level !== level ? undefined : state;
}

async function run(title, gradleTask, properties, retry, finish) {
  const key = stateKey();
  if (states.get(key)?.phase === "running") return;
  states.set(key, { phase: "running", title, startedAt: Date.now() });
  notice.hidden = true;
  render();
  try {
    states.set(key, finish(await runGradle(target.folder, build, gradleTask, properties)));
  } catch (error) {
    states.set(key, { phase: "failed", error: error.message, retry });
  }
  if (target && stateKey() === key) render();
}

function check() {
  return run("Looking for newer versions", "checkUpdates", [`-PupdateLevel=${level}`], check, (report) => {
    const major = withLinked(report.updates.filter(({ change }) => change === "major"), report.updates);
    return { phase: "report", report, chosen: new Set(report.updates.filter((update) => !major.has(update))) };
  });
}

function apply() {
  const { report, chosen } = currentState();
  const modules = [...chosen].map((update) => update.modules[0]);
  return run(
    "Writing the new versions",
    "applyUpdates",
    [`-PupdateLevel=${report.level}`, `-PupdateOnly=${modules.join(",")}`],
    check,
    (applied) => ({ phase: "applied", count: applied.updates.length }),
  );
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
  const where = build ? `the \`${build}\` folder` : "the root folder";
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
        `Update the Gradle dependencies of the build in ${where}, up to ${level} versions.`,
        `From that folder, list the updates with \`./gradlew -q -I "${script}" checkUpdates "-PupdateLevel=${level}"\`.`,
        'The task `applyUpdates` writes them; `"-PupdateOnly=group:name,plugin.id"` and `"-PupdateExclude=..."` choose modules, and the wrapper is called `gradle`.',
        "Apply the patch and minor updates first, then build and test. Then apply each major update on its own and build again; leave it out if it needs more than a small fix.",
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
  backButton.hidden = !target.chosen;
  checkButton.disabled = running;
  const builds = element("builds");
  builds.hidden = target.builds.length < 2;
  segments(
    builds,
    target.builds,
    build,
    (path) => ({ label: path || "root", title: `Gradle build in ${path || "the root folder"}` }),
    false,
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
      title: value === "patch" ? "Patch versions only" : `Up to ${value} versions`,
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
    create("span", "meta", versions, ` · ${update.file}:${update.line}`),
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
      .filter(({ modules }) => modules.some((module) => update.modules.includes(module)))
      .forEach((other) => linked.add(other));
  }
  return linked;
}

function skippedList({ skipped, unresolved }) {
  const left = [...skipped, ...unresolved];
  if (left.length === 0) return [];
  const rows = left.map(({ module, current, reason }) => {
    const text = create(
      "span",
      "text",
      create("span", "name", module),
      create("span", "versions", current),
      create("span", "meta", reason.split("\n")[0]),
    );
    text.title = reason;
    return create("li", "row", text);
  });
  return [
    create("details", "", create("summary", "", `${left.length} skipped or not found`), create("ul", "list", ...rows)),
  ];
}

function renderReport({ report, chosen }) {
  const left = skippedList(report);
  if (report.updates.length === 0) {
    const text = report.level === "major" ? "" : `No newer version up to ${report.level}.`;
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
  const groups = LEVELS.map((change) => [change, report.updates.filter((update) => update.change === change)])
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
  applyButton.textContent = count === 0 ? "Apply" : `Apply ${plural(count, "update")}`;
  delegateButton.disabled = delegating;
}

// Gradle buries the cause of a failure in a page of advice.
function showFailure({ error, retry }) {
  const cause = error.match(/\* What went wrong:\s*\r?\n([^\r\n]+)/)?.[1];
  const details = cause || error.includes("\n") || error.length > 200 ? [create("pre", "", error)] : [];
  showMessage(
    "Gradle could not finish",
    cause ?? (details.length > 0 ? "" : error),
    ...details,
    create("div", "actions", button("Try again", "button primary", retry)),
  );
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
      `Finds newer versions of the dependencies, plugins and wrapper, ${level === "patch" ? "patches only" : `up to ${level} versions`}.`,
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
    showMessage(
      `${plural(state.count, "update")} written`,
      "Build and test the project before you commit.",
      create("div", "actions", button("Check again", "button", check)),
    );
  } else {
    showFailure(state);
  }
}

function showElapsed() {
  const elapsed = element("elapsed");
  const startedAt = currentState()?.startedAt;
  if (!elapsed || !startedAt) return;
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  elapsed.textContent = `${seconds} s · the first run of Gradle can take a few minutes`;
}

function choose(candidate) {
  target = candidate;
  build = candidate.builds[0];
  say("");
  render();
  content.scrollTop = 0;
}

function showProjects(title, text, candidates) {
  const heading = create("h2", "", title);
  heading.setAttribute("role", "status");
  const rows = candidates.map((candidate) => {
    const paths = candidate.builds.map((path) => path || "root").join(", ");
    const row = button(
      create("span", "text", create("span", "name", candidate.name), create("span", "meta", paths)),
      "row project",
      () => choose({ ...candidate, chosen: true }),
    );
    row.append(icon("chevron", 12));
    return create("li", "", row);
  });
  content.replaceChildren(
    create("div", "intro", heading, create("p", "", text)),
    create("ul", "list", ...rows),
  );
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
    const candidates = await findGradleProjects(projects, task?.projectId);
    if (stale()) return;
    const title = task ? `${project?.name ?? task.title} does not use Gradle` : "No task selected";
    if (candidates.length > 0) showProjects(title, "Choose one of your Gradle projects.", candidates);
    else showMessage(title, "None of your projects has a Gradle wrapper (gradlew).");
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
backButton.append(icon("chevron", 14));
backButton.title = "Choose another project";
backButton.setAttribute("aria-label", backButton.title);
backButton.addEventListener("click", showSelection);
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
