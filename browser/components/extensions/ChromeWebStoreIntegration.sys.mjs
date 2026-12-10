/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Offers to install a Chrome extension when the user visits its page on the
 * Chrome Web Store. Installation uses ChromeExtensionImporter, which verifies
 * the package's developer and Web Store signatures and then goes through the
 * normal add-on permission prompt.
 */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  ChromeExtensionImporter:
    "resource://gre/modules/addons/ChromeExtensionImporter.sys.mjs",
});

const NOTIFICATION_VALUE = "chrome-web-store-install";
const CWS_HOSTS = new Set(["chromewebstore.google.com", "chrome.google.com"]);

function extensionIdForURI(uri) {
  try {
    if (!uri.schemeIs("https") || !CWS_HOSTS.has(uri.host)) {
      return null;
    }
  } catch (ex) {
    return null;
  }
  let path = uri.filePath;
  if (uri.host == "chrome.google.com" && !path.startsWith("/webstore/")) {
    return null;
  }
  if (!/\/detail\//.test(path)) {
    return null;
  }
  return lazy.ChromeExtensionImporter.parseWebStoreId(path + "/");
}

export const ChromeWebStoreIntegration = {
  enabled() {
    return Services.prefs.getBoolPref(
      "extensions.chromeWebStore.installBar.enabled",
      true
    );
  },

  /**
   * @param {ChromeWindow} window
   */
  init(window) {
    let listener = {
      onLocationChange: (browser, webProgress, request, location) => {
        if (webProgress.isTopLevel) {
          this.update(window, browser, location);
        }
      },
    };
    window.gBrowser.addTabsProgressListener(listener);
    window.addEventListener(
      "unload",
      () => window.gBrowser?.removeTabsProgressListener(listener),
      { once: true }
    );
  },

  update(window, browser, location) {
    let gBrowser = window.gBrowser;
    let box = gBrowser.getNotificationBox(browser);
    let existing = box.getNotificationWithValue(NOTIFICATION_VALUE);
    let id = this.enabled() ? extensionIdForURI(location) : null;
    if (!id) {
      if (existing) {
        box.removeNotification(existing);
      }
      return;
    }
    if (existing?.dataset.extensionId == id) {
      return;
    }
    if (existing) {
      box.removeNotification(existing);
    }
    box
      .appendNotification(
        NOTIFICATION_VALUE,
        {
          label: { "l10n-id": "chrome-web-store-install-bar" },
          priority: box.PRIORITY_INFO_MEDIUM,
        },
        [
          {
            "l10n-id": "chrome-web-store-install-button",
            callback: () => {
              this.install(window, browser, id);
              return false;
            },
          },
        ]
      )
      .then(notification => {
        if (notification) {
          notification.dataset.extensionId = id;
        }
      });
  },

  async install(window, browser, id) {
    try {
      await lazy.ChromeExtensionImporter.installFromChromeWebStore(id, {
        browser,
        installingURI: browser.currentURI,
      });
    } catch (ex) {
      console.error("Chrome Web Store install failed", ex);
      let [title, message] = await window.document.l10n.formatValues([
        "chrome-web-store-install-failed-title",
        { id: "chrome-web-store-install-failed", args: { reason: ex.message } },
      ]);
      Services.prompt.alert(window, title, message);
    }
  },
};
