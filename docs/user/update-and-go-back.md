---
type: how-to
audience: user
---

# Update, and go back

There are two kinds of update: the engines and models the Stack runs, and the Stack itself. Both can be undone. Each takes about 5 minutes.

## Update an engine

1. Open **Updates**.
2. Click **Check now**. This reads the list of new versions from the internet. The Stack also does this by itself unless you turn the check off. See [what leaves your computer](privacy.md).
3. Find an engine marked **Update available** and click **Update**.
4. Confirm. The engine stops, switches to the new build, and starts again. If the new build does not answer, the Stack keeps the old one.

You will know it worked when the card says "Up to date".

## Go back to the old engine

After an update, the Stack keeps the old build. On the **Updates** screen, click **Go back to** and the old version number, then confirm.

The button shows up after an update you made on this page, in the same browser. If you used another browser, ask the Helper, or see the [developer docs](../dev/admin-api.md) for the rollback route.

## Update the Stack itself

The Stack checks for a new release of itself by default, at most every 12 hours. It only tells you. Nothing is downloaded or installed until you click **Update**.

1. Open **Stack version** (under Maintain). It says "Installed", and either "Update available" with a version number or "You have the newest release".
2. To look right now, click **Check now**.
3. Click **Update to** and the version, then confirm.

The Stack restarts for about a minute and the page reconnects by itself. It downloads the release, checks the checksum, switches over and starts the new build. If the new build does not answer within about 30 seconds, the old one comes back by itself and the screen says "did not start, so" your old version "is running again". Your models and settings are never touched.

You will know it worked when the screen says "Updated to" the new version.

An update is also shown as "Update available" next to **Stack version** in the menu and on the Overview. A newer release also appears as a quiet "good to know" item on **Health**, and in Home under Settings, then Stack.

If the screen says "This Stack was not installed by the Stack's own installer, so it cannot update itself", the Stack was placed by Home's installer or built by hand. Its owner updates it.

### Go back to the old Stack

On **Stack version**, click **Go back to** and the old version, then confirm. The old build comes back after about a minute and the new one is kept, so you can go forward again the same way.

### Turn the check off

In **Settings**, switch off **Tell me when updates are available**. The Stack then makes no update requests at all, for itself, its engines or the model list, and **Stack version** says checking is off. See [what leaves your computer](privacy.md).

### If you cannot use the page

The page only works for a Stack you installed with the installer. If you run the Stack some other way, the screen says why it cannot update itself. From Terminal, the same two steps are:

```
bash ~/.maipai-stack/install.sh update --tag v0.2.6
bash ~/.maipai-stack/install.sh rollback
```

Replace `v0.2.6` with the release you want.

## Still need help?

Read [If something is not working](fix-a-problem.md).
