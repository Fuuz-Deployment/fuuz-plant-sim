---
title: Install VS Code, Claude Code and the Fuuz extension
minutes: 10
check: claude.tools
---
Everything in this course runs on your own PC, so Fuuz cannot check it. You confirm this step yourself.

## Steps

1. Install or update **Visual Studio Code** to version 1.101 or later (**Help > About** shows the version).
2. Install **Claude Code**. Either install the Claude Code extension from the VS Code Marketplace, or install the
   command line tool and run `claude` in VS Code's terminal. Sign in when it asks.
3. If you ever installed an older Fuuz extension, remove it first. In a terminal:

   ```
   code --uninstall-extension cscott.fuuz-vscode-extension
   code --uninstall-extension fuuz.fuuz-vscode-extension
   ```

   It is fine if these say the extension is not installed.

4. Install **Fuuz for VS Code**. It is in open beta, so install the pre-release:

   ```
   code --install-extension fuuz.fuuz-vscode --pre-release
   ```

   Or in VS Code: **Extensions**, search **Fuuz**, open **Fuuz for VS Code**, click **Switch to Pre-Release
   Version**, then **Install**.

5. Reload VS Code. The Fuuz icon appears in the activity bar on the left.
6. Check **Mark as done**.

## You should see

The Fuuz icon in the activity bar. Clicking it opens the Fuuz view with **Add Connection by API Key**.

## If it does not work

- **"Unable to install, requires VS Code 1.101"**: update VS Code first.
- **No Fuuz icon after reloading**: open **Extensions** and check that **Fuuz for VS Code** is enabled and that no
  older Fuuz extension is still installed.
