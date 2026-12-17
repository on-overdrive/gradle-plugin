const REPORT_MARKER = "OVERDRIVE_UPDATES ";
const SCRIPT_PATH = "overdrive/plugins/gradle-updates/gradle/updates.init.gradle";
const GRADLE_TIMEOUT_SECONDS = 600;
const onWindows = navigator.userAgent.includes("Windows");
const onMac = navigator.userAgent.includes("Mac");

const element = (id) => document.getElementById(id);
const buildSelect = element("build");
const levelSelect = element("level");
const checkButton = element("check");
const applyButton = element("apply");
const delegateButton = element("delegate");
const message = element("message");
const updateList = element("updates");
const others = element("others");

let task = null;
let folder = "";
let busy = false;

function node(tag, text, className) {
  const created = document.createElement(tag);
  created.textContent = text;
  if (className) created.className = className;
  return created;
}

function refreshButtons() {
  const hasBuild = buildSelect.options.length > 0;
  checkButton.disabled = busy || !hasBuild;
  applyButton.disabled = busy || updateList.querySelector("input:checked") === null;
  delegateButton.disabled = busy || !hasBuild || !task?.providerIdentifier;
  buildSelect.disabled = levelSelect.disabled = busy;
}

async function whileBusy(text, action) {
  busy = true;
  message.textContent = text;
  refreshButtons();
  try {
    await action();
  } catch (error) {
    message.textContent = error.message;
  } finally {
    busy = false;
    refreshButtons();
  }
}

function clearReport() {
  updateList.replaceChildren();
  others.hidden = true;
}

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

async function findBuilds() {
  const result = await overdrive.process.run(
    "git",
    ["-c", "core.quotepath=off", "ls-files", "--cached", "--others", "--exclude-standard", "--", "gradlew", "*/gradlew"],
    { directory: folder },
  );
  if (result.exitCode !== 0) {
    throw new Error(`Git could not list the files of ${folder}:\n${result.standardError.trim()}`);
  }
  return result.standardOutput
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((path) => path.replace(/\/?gradlew$/, ""));
}

async function show(selected) {
  // The event also comes when only the state of the task changed.
  if (selected?.id === task?.id) {
    task = selected;
    return;
  }
  task = selected;
  buildSelect.replaceChildren();
  clearReport();
  refreshButtons();
  if (!task) {
    message.textContent = "Select a task.";
    return;
  }
  const shown = task;
  const projects = (await overdrive.projects.list()) ?? [];
  if (shown.id !== task?.id) return;
  folder = shown.worktreePath || projects.find(({ id }) => id === shown.projectId)?.path || "";
  if (!folder) {
    message.textContent = "This task has no folder.";
    return;
  }
  message.textContent = "Looking for Gradle builds…";
  try {
    const builds = await findBuilds();
    if (shown.id !== task?.id) return;
    buildSelect.replaceChildren(...builds.map((path) => new Option(path || "(root)", path)));
    message.textContent = builds.length > 0 ? "" : `No gradlew file in ${folder}. Select a task of a Gradle project.`;
  } catch (error) {
    if (shown.id === task?.id) message.textContent = error.message;
  }
  refreshButtons();
}

async function runGradle(gradleTask, properties) {
  const directory = buildSelect.value ? `${folder}/${buildSelect.value}` : folder;
  const gradleArguments = [
    "-q",
    "-I",
    await scriptFile(),
    gradleTask,
    "-PupdateFormat=json",
    `-PupdateLevel=${levelSelect.value}`,
    ...properties,
  ];
  const result = onWindows
    ? await overdrive.process.run(`${directory}/gradlew.bat`.replaceAll("/", "\\"), gradleArguments, {
        directory,
        timeoutSeconds: GRADLE_TIMEOUT_SECONDS,
      })
    : await overdrive.process.run("sh", ["./gradlew", ...gradleArguments], {
        directory,
        timeoutSeconds: GRADLE_TIMEOUT_SECONDS,
      });
  if (result.timedOut) throw new Error("Gradle took more than ten minutes.");
  const line = result.standardOutput.split("\n").find((text) => text.startsWith(REPORT_MARKER));
  if (result.exitCode !== 0 || !line) {
    throw new Error(result.standardError.trim() || result.standardOutput.trim() || "Gradle gave no report.");
  }
  return JSON.parse(line.slice(REPORT_MARKER.length));
}

function updateItem(update) {
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.value = update.modules[0];
  checkbox.checked = update.change !== "major";
  checkbox.addEventListener("change", refreshButtons);
  const text = document.createElement("span");
  text.append(
    update.modules.join(", "),
    node("small", `${update.current} → ${update.latest} · ${update.change}`, update.change),
    node("small", `${update.file}:${update.line}`),
  );
  const label = document.createElement("label");
  label.append(checkbox, text);
  const item = document.createElement("li");
  item.append(label);
  return item;
}

function showReport(report) {
  updateList.replaceChildren(...report.updates.map(updateItem));
  const left = [...report.skipped, ...report.unresolved];
  others.hidden = left.length === 0;
  others.querySelector("summary").textContent = `${left.length} skipped or not resolved`;
  others.querySelector("ul").replaceChildren(
    ...left.map(({ module, current, reason }) => {
      const item = node("li", `${module} ${current}`);
      item.append(node("small", reason));
      return item;
    }),
  );
  message.textContent =
    report.updates.length > 0 ? `${report.updates.length} updates available.` : "Everything is up to date.";
}

checkButton.addEventListener("click", () =>
  whileBusy("Gradle looks for newer versions…", async () => {
    clearReport();
    const checked = task.id;
    const report = await runGradle("checkUpdates", []);
    if (checked === task?.id) showReport(report);
  }),
);

applyButton.addEventListener("click", () =>
  whileBusy("Gradle writes the new versions…", async () => {
    const modules = [...updateList.querySelectorAll("input:checked")].map(({ value }) => value);
    const applied = task.id;
    const report = await runGradle("applyUpdates", [`-PupdateOnly=${modules.join(",")}`]);
    if (applied !== task?.id) return;
    clearReport();
    message.textContent = `${report.updates.length} updates written. Build the project before you commit.`;
  }),
);

delegateButton.addEventListener("click", () =>
  whileBusy("Creating the task…", async () => {
    const script = await scriptFile();
    const where = buildSelect.value ? `the \`${buildSelect.value}\` folder` : "the root folder";
    await overdrive.tasks.create({
      projectId: task.projectId,
      providerIdentifier: task.providerIdentifier,
      title: "Update the Gradle dependencies",
      prompt: [
        `Update the Gradle dependencies of the build in ${where}, up to ${levelSelect.value} versions.`,
        `From that folder, list the updates with \`./gradlew -q -I "${script}" checkUpdates "-PupdateLevel=${levelSelect.value}"\`.`,
        'The task `applyUpdates` writes them; `"-PupdateOnly=group:name,plugin.id"` and `"-PupdateExclude=..."` choose modules, and the wrapper is called `gradle`.',
        "Apply the patch and minor updates first, then build and test. Then apply each major update on its own and build again; leave it out if it needs more than a small fix.",
        "Never change a version frozen by a comment such as NE PAS METTRE A JOUR.",
        "Finish with what was updated, what was left out and why. Do not commit or push unless asked.",
      ].join("\n"),
    });
    message.textContent = "The agent started in a new task.";
  }),
);

buildSelect.addEventListener("change", () => {
  clearReport();
  refreshButtons();
});
levelSelect.addEventListener("change", () => {
  clearReport();
  refreshButtons();
});
overdrive.on("task.selected", show);
refreshButtons();
overdrive
  .ready()
  .then(() => overdrive.tasks.selected())
  .then(show)
  .catch((error) => {
    message.textContent = error.message;
  });
