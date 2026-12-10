---
type: reference
audience: user
---

# A tour of the admin page

The admin page has these screens, in five groups: General, Models, Styles, Monitor and Maintain. This page covers the ones you will use most. Pick one from the list on the left, or on a phone from the bar at the bottom. Press `Command` and `K` to jump to any screen by name.

The bar at the top shows the Stack's state in a few words ("Everything is running" or "Needs attention") and whether the page is getting live updates. The moon and sun button switches light and dark.

## Sign in

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/admin/sign-in-desktop-dark.webp">
  <img src="../images/admin/sign-in-desktop-light.webp" alt="The sign-in box with one password field and a Sign in button." width="480">
</picture>

One password, set the first time you open the page. See [Sign in for the first time](sign-in.md).

## Overview

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/admin/overview-laptop-desktop-dark.webp">
  <img src="../images/admin/overview-laptop-desktop-light.webp" alt="Overview of a laptop with an external graphics card: a needs-attention headline, separate cards for the machine, memory, disk, each graphics card and updates, then one card per feature." width="720">
</picture>

The first screen after you sign in. It shows status, version, how long the Stack has been up, how much memory is in use, and one card per feature. Each card says which model is answering. When a newer Stack exists, "Update available" shows here too.

### The server name

The top of the Overview carries this Stack's name, so you can tell one Stack from another. By default it is the computer's own name. To change it, open **Settings**, switch on **Show advanced settings**, and fill in **Server name**. Leave it empty to go back to the computer's name. No restart is needed.

### This computer

Under the name is a group of separate cards, each showing one part of the computer. A card with nothing to show is left out.

- **The machine.** The system and version, the processor cores, and a chip if something needs a look.
- **Memory.** A ring showing how much is in use. On a Mac, all memory is shared with the graphics, so one ring covers both.
- **Disk.** A bar for the free space.
- **One card per graphics card.** Its video memory, how much is in use and how busy it is, plus bars for temperature and fan speed when the computer reports them. A card connected from outside the computer (an eGPU) carries an **External** badge.
- **Temperatures and fans.** The processor and the cooling, on a laptop or a desktop with sensors.
- **System updates.** How many updates wait, with a link to **Computer updates**.
- **Apple silicon.** On a Mac, the chip and its shared memory.

A computer with no graphics card says so and runs on the processor. The cards link to **Hardware** for the details.

On a wide window the page uses the full width, up to 90 rem, so the cards sit side by side. On a phone they stack.

### What needs attention

The headline says "Everything is running" or "Something needs attention". It counts every open item on **Health** except the quiet ones, so a warning counts too. Under it, a link such as "2 things are good to know" opens the quiet list. See [Health](#health).

## Activity

**Activity** answers "what is it doing right now?". **Running now** lists each job with how far along it is, how long it has run and how long is left. The Stack only shows a time left when it can work one out. **Waiting** lists jobs in the order they will start, and says why each one waits, such as a video that has to finish first or memory that is running low.

Below that, **This computer** shows free memory, the hottest part, and which engines hold memory. **Finished lately** lists the last jobs, with how each one ended. Press **Pause** or **Stop** on a job to change what it does. Stop on a waiting job takes it out of the line. If something needs you, a line at the bottom takes you to **Health**.

## AI and models

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/admin/models-desktop-dark.webp">
  <img src="../images/admin/models-desktop-light.webp" alt="AI and models screen with a card for each feature, a search box and a Recommended setup button." width="720">
</picture>

One card for each feature with an on and off switch, the model it uses and its status. Search finds a model by name, version or description. This is the same page Home shows. See [Choose features and models](features-and-models.md).

## Resources

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/admin/resources-desktop-dark.webp">
  <img src="../images/admin/resources-desktop-light.webp" alt="Resources screen with a memory bar split by engine and history charts." width="720">
</picture>

A live bar of memory split by engine, then CPU, swap, waiting requests and disk used by models. Charts below show the last hour, 24 hours or 7 days. A number marked "Comfortable" means plenty of room. "Getting tight" means the Stack is starting to hold work back.

## Hardware

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/admin/hardware-laptop-desktop-dark.webp">
  <img src="../images/admin/hardware-laptop-desktop-light.webp" alt="Hardware screen for a laptop with an external graphics card, with temperature, fan and power readings per device." width="720">
</picture>

The page for this computer's temperatures, fans and power. Reading is always on, with no setting to turn on. The page lists each sensor with its warning and critical limits where the hardware gives them, and a one-hour history for each. Alerts show at the top.

What it can read or change depends on the computer:

- **Mac:** a Mac gives programs no temperature or fan readings without administrator rights, so the Stack reads none and changes nothing.
- **Linux, any computer:** temperatures and fans from the system's own sensors, where the computer exposes them.
- **Computers with an NVIDIA card:** temperature, fan, power and load, and a power limit you can hold.
- **MSI laptops with the msi-ec driver loaded:** fan mode, Cooler Boost and shift mode.
- **A Razer cooling pad plugged in over USB:** its speed.

Anything not available on your computer is listed under **Not available on this computer**, with the reason.

Changing a fan or a power limit is off by default. To allow it, open **Settings** and switch on **Allow the Stack to change fans and power limits**. It also needs the root helper, a small separate program the installer's release carries (`hwctl/install-hwctl.sh`) that can do only those few bounded changes. Without the helper the page says it can only read. Each change holds for 15 minutes (set in Settings under **How long a hardware change holds**) and then goes back to automatic. It also ends when the Stack restarts and when any sensor reaches its critical limit. **Give back to automatic** ends it at once.

## Engines

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/admin/engines-desktop-dark.webp">
  <img src="../images/admin/engines-desktop-light.webp" alt="Engines screen with a card per installed engine and recent log lines." width="720">
</picture>

Each installed engine with its version and a **Restart** button. The recent log lines are at the bottom, with secrets removed.

## Health

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/admin/health-desktop-dark.webp">
  <img src="../images/admin/health-desktop-light.webp" alt="Health screen with items that need you, each with one button, and a quiet Good to know list." width="720">
</picture>

A list of what needs you. Each item says what is wrong, why, and has one button, either a fix or a link to the screen where you finish the job. An empty list reads "All clear".

Each item has a level:

- **Critical** and **Error** (red) and **Warning** (amber) count as needing attention. They turn the Overview headline to "Something needs attention" and put a number on **Health** in the sidebar.
- **Good to know** (quiet grey) is not a problem, such as a newer Stack release or an engine with a newer build. It gets a grey badge on the sidebar and its own list, and it is never counted.

What can appear here: a full disk, waiting computer updates or a restart they need, a newer Stack, engines and models with newer builds, a stopped or stuck download, a setting that waits for a restart, a Tailscale address that is missing, a network route that is down, and hardware care alerts (a hot sensor, a stopped fan, an eGPU that went missing).

Click **Remind me tomorrow** on an item to hide it for a day. It comes back if it is still true. Serious items, such as a critical temperature, a failed download or a full disk, cannot be hidden.

Home shows the same items, on the same Health page, in Home's Settings under Stack and in its Repairs list. Home gets one `health.changed` event with the counts when they change. Snoozing an item in one place snoozes it in the other.

## Updates

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/admin/updates-desktop-dark.webp">
  <img src="../images/admin/updates-desktop-light.webp" alt="Updates screen showing installed and newest versions for each engine." width="720">
</picture>

Installed and newest versions, **Check now**, **Update**, and **Go back**. See [Update, and go back](update-and-go-back.md).

## Stack version

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/admin/stack-version-desktop-dark.webp">
  <img src="../images/admin/stack-version-desktop-light.webp" alt="Stack version screen on a Stack the installer did not place, saying it cannot update itself." width="720">
</picture>

Shows "Installed" and the newest release, with **Check now**, **Update to** and **Go back to**. See [Update, and go back](update-and-go-back.md).

## Computer updates

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/admin/os-updates-laptop-desktop-dark.webp">
  <img src="../images/admin/os-updates-laptop-desktop-light.webp" alt="Computer updates screen listing five waiting updates, three of them security updates." width="720">
</picture>

The operating system's own updates: how many are waiting, how many are security updates, and whether the computer needs a restart to finish an earlier one. Reading the list is local. **Check now** refreshes it from the package mirrors or from Apple.

- **Linux (Ubuntu, Debian):** the Stack can install the updates with **Install** and the number waiting. This is off by default. Switch on **Allow the Stack to install operating system updates** in Settings, and install the second root helper (`hwctl/install-osctl.sh`). The helper does two things only, refresh and upgrade. Without both, the page lists updates and nothing more.
- **Mac:** the page lists updates only after you click **Check now**. Install them in System Settings, because they restart the Mac.

The Stack never restarts the computer by itself. If a restart is needed, the page says so, and **Restart the computer** is a separate choice that works only when you have switched on "Allow restarting the computer from the admin page" in Settings.

## Settings

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/admin/settings-desktop-dark.webp">
  <img src="../images/admin/settings-desktop-light.webp" alt="Settings screen with grouped settings, a Save button and a Discard button." width="720">
</picture>

Every setting the Stack declares, grouped, with a plain sentence under each. Change what you want, click **Save**. Some changes say they need a restart. Switch on **Show advanced settings** to see more.

## Helper

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/admin/helper-desktop-dark.webp">
  <img src="../images/admin/helper-desktop-light.webp" alt="Helper chat with a question, an answer and a change waiting for your click." width="720">
</picture>

A chat box for questions about this computer, also open from the sparkle button at the top right of any screen. See [Ask the Helper a question](helper.md).

## Connections

Make, see and revoke the keys other programs use to call the Stack. Each row shows what the key may do and when it was last used. See [Let another program use the Stack](app-keys.md).

## Tools

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/admin/tools-desktop-dark.webp">
  <img src="../images/admin/tools-desktop-light.webp" alt="Tools screen with a readiness check, diagnostics, and restart buttons." width="720">
</picture>

A readiness check (one small real request through each feature), a diagnostics download, **Restart the Stack**, and **Restart the computer**. The last one is switched off until you turn on "Allow restarting the computer from the admin page" in Settings.

## Account

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/admin/account-desktop-dark.webp">
  <img src="../images/admin/account-desktop-light.webp" alt="Account screen with fields for the current and new admin password." width="720">
</picture>

Change the one admin password. See [Sign in for the first time](sign-in.md#change-the-password).

## On a phone

Every screen fits a 375 pixel wide phone. The page works in light and dark. You reach it from a phone only through Tailscale, as described in [Sign in for the first time](sign-in.md).

## Still need help?

Read [If something is not working](fix-a-problem.md).
