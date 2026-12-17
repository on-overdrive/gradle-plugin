overdrive.commands.register("open", () => {
  overdrive.panels.open("updates").catch((error) => console.error("Gradle updates:", error.message));
});
