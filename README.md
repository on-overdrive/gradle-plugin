# Gradle updates

An [Overdrive](https://github.com/on-overdrive/overdrive) plugin that updates
the dependencies, plugins and wrapper of Gradle builds, for you and for agents.

## Install

Copy this folder to the plugins folder of Overdrive, keeping the name
`gradle-updates`, since agents find the script there:
`%AppData%\overdrive\plugins\gradle-updates` on Windows. Then reload the
plugins and approve the permissions in Settings → Plugins.

## Use

- **Panel**: the Gradle tab of the side panel, or _Gradle updates: open the
  panel_ in the palette. It follows the task on screen; when that task has no
  Gradle build, it lists your projects that have one. Check, choose, apply.
  Major updates start unchecked.
- **Give to an agent**: starts a task whose agent applies the updates and
  builds after each major one.
- **Context profile**: choose _Gradle updates_ when you create a task, and its
  agent knows the commands below.

## Commands

```sh
./gradlew -q -I <plugin>/gradle/updates.init.gradle checkUpdates
./gradlew -q -I <plugin>/gradle/updates.init.gradle applyUpdates "-PupdateLevel=minor"
```

| Property                            | Effect                                                        |
| ----------------------------------- | ------------------------------------------------------------- |
| `-PupdateLevel=patch\|minor\|major` | Largest change allowed, `major` by default                    |
| `"-PupdateOnly=a:b,plugin.id"`      | Only these modules; the wrapper is `gradle`                   |
| `"-PupdateExclude=a:b"`             | All but these modules                                         |
| `-PupdateJdbc=true`                 | Includes the JDBC drivers                                     |
| `-PupdateFormat=json`               | One line of JSON after `OVERDRIVE_UPDATES`                    |

Versions are read from `*.gradle`, `*.gradle.kts`, `gradle.properties` and
`*.versions.toml`, written in place or through a variable. They are looked up
in the repositories of the build, with its credentials. Pre-releases are left
out, and so is a version with the comment `NE PAS METTRE A JOUR` or
`do not update` on its line or the line above.
