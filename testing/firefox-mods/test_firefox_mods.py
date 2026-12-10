# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

"""
End-to-end checks for the firefox-mods branch, run in the real built browser:

    ./mach marionette-test testing/firefox-mods/test_firefox_mods.py

Optional environment variables:
    MODS_SHOT_DIR   directory to write PNG screenshots to
    MODS_CRX        path to a .crx file used for the install-from-file test
    MODS_NETWORK=1  also run the tests that download from the Chrome Web Store
"""

import base64
import os
import unittest

from marionette_driver import By, Wait
from marionette_driver.errors import NoAlertPresentException
from marionette_driver.marionette import Alert
from marionette_harness import MarionetteTestCase

SHOT_DIR = os.environ.get("MODS_SHOT_DIR")
CRX_PATH = os.environ.get("MODS_CRX")
NETWORK = os.environ.get("MODS_NETWORK") == "1"

UBOL_ID = "ddkjiahejlhfcafbddmgiahcphecmpfh"
DARK_READER_ID = "eimadpbcbfnmbkopoojfekhnkhdbieeh"


class FirefoxModsTestCase(MarionetteTestCase):
    def setUp(self):
        super().setUp()
        self.marionette.set_context("chrome")
        # Test profiles may relax add-on signing; enforce it like release.
        self.marionette.set_pref("xpinstall.signatures.required", True)

    def tearDown(self):
        self.marionette.set_context("chrome")
        super().tearDown()

    # ---------- helpers ----------

    def shot(self, name, element=None):
        if not SHOT_DIR:
            return
        os.makedirs(SHOT_DIR, exist_ok=True)
        with self.marionette.using_context("chrome"):
            data = self.marionette.screenshot(element=element, full=False)
        with open(os.path.join(SHOT_DIR, name + ".png"), "wb") as f:
            f.write(base64.b64decode(data))

    def js(self, script, args=None):
        return self.marionette.execute_script(script, script_args=args or [])

    def ajs(self, body, args=None, timeout=60000):
        """Runs an async function body; its return value is the result."""
        self.marionette.timeout.script = timeout / 1000
        return self.marionette.execute_async_script(
            f"""
            let resolve = arguments[arguments.length - 1];
            (async () => {{ {body} }})().then(
              v => resolve({{ ok: true, v }}),
              e => resolve({{ ok: false, e: String(e) + "\\n" + (e.stack || "") }})
            );
            """,
            script_args=args or [],
        )

    def ajs_ok(self, body, args=None, timeout=60000):
        r = self.ajs(body, args, timeout)
        self.assertTrue(r["ok"], r.get("e"))
        return r["v"]

    def restart(self):
        self.marionette.restart(in_app=True)
        self.marionette.set_context("chrome")
        Wait(self.marionette, timeout=30).until(
            lambda m: m.execute_script(
                "return !!window.gBrowser && gBrowser.tabs.length > 0"
            )
        )

    def open_tab_context_menu(self, tab_index):
        """Right-clicks a tab with a real pointer action and waits for the menu."""
        Wait(self.marionette, timeout=10).until(
            lambda m: m.execute_script(
                "return document.getElementById('tabContextMenu').state == 'closed'"
            )
        )
        tab = self.js(
            "return gBrowser.visibleTabs[arguments[0]];", [tab_index]
        )
        chain = self.marionette.actions.sequence(
            "pointer", "mouse", {"pointerType": "mouse"}
        )
        chain.pointer_move(0, 0, origin=tab).pointer_down(button=2).pointer_up(
            button=2
        ).perform()
        self.marionette.actions.release()
        Wait(self.marionette, timeout=10).until(
            lambda m: m.execute_script(
                "return document.getElementById('tabContextMenu').state == 'open'"
            )
        )

    def activate_menuitem(self, item_id, submenu_id=None):
        if submenu_id:
            self.ajs_ok(
                """
                let menu = document.getElementById(arguments[0]);
                let shown = new Promise(r => menu.menupopup.addEventListener(
                  "popupshown", r, { once: true }));
                menu.openMenu(true);
                await shown;
                """,
                [submenu_id],
            )
        self.js(
            """
            let item = document.getElementById(arguments[0]);
            if (item.hidden || item.disabled) {
              throw new Error(arguments[0] + " is not available");
            }
            item.closest("menupopup").activateItem(item);
            """,
            [item_id],
        )

    def answer_window_prompt(self, text):
        """Fills and accepts the prompt opened by the browser."""
        Wait(self.marionette, timeout=10, ignored_exceptions=[NoAlertPresentException]).until(
            lambda m: Alert(m).text is not None
        )
        alert = Alert(self.marionette)
        alert.send_keys(text)
        alert.accept()

    # ---------- 3. Bing default search ----------

    def test_01_bing_default_on_new_profile(self):
        name = self.ajs_ok(
            """
            const { SearchService } = ChromeUtils.importESModule("moz-src:///toolkit/components/search/SearchService.sys.mjs");
            await SearchService.init();
            return (await SearchService.getDefault()).name;
            """
        )
        self.assertEqual(name, "Bing")

        # The engine list is still available in Settings and can be changed.
        find_select = """
            let sel = document.getElementById("defaultEngineNormal");
            if (sel && sel.localName == "setting-control") {
              sel = sel.controlEl;
            }
            return sel;
        """
        with self.marionette.using_context("content"):
            self.marionette.navigate("about:preferences#search")
            Wait(self.marionette, timeout=15).until(
                lambda m: m.execute_script(
                    "let sel = (() => {" + find_select + "})();"
                    "return !!sel && sel.querySelectorAll('moz-option').length > 1;"
                )
            )
            engines = self.marionette.execute_script(
                "let sel = (() => {" + find_select + "})();"
                "let opts = Array.from(sel.querySelectorAll('moz-option'),"
                "  o => [o.value, o.label || o.getAttribute('label')]);"
                "return [sel.value, opts];"
            )
        labels = dict(engines[1])
        self.assertEqual(labels.get(engines[0]), "Bing", engines)
        self.assertIn("DuckDuckGo", labels.values())
        self.shot("search-settings-bing")

        # Choose another engine like a user would, and check it survives a
        # restart (the new-profile default must not be re-applied).
        ddg = next(v for v, label in engines[1] if label == "DuckDuckGo")
        with self.marionette.using_context("content"):
            self.marionette.execute_script(
                "let sel = (() => {" + find_select + "})();"
                "sel.value = arguments[0];"
                "sel.dispatchEvent(new Event('change', { bubbles: true }));",
                script_args=[ddg],
            )
        Wait(self.marionette, timeout=10).until(
            lambda m: m.execute_script(
                'const { SearchService } = ChromeUtils.importESModule("moz-src:///toolkit/components/search/SearchService.sys.mjs"); return SearchService.defaultEngine?.name;'
            )
            == "DuckDuckGo"
        )
        self.restart()
        name = self.ajs_ok(
            'const { SearchService } = ChromeUtils.importESModule("moz-src:///toolkit/components/search/SearchService.sys.mjs");'
            "await SearchService.init();"
            "return (await SearchService.getDefault()).name;"
        )
        self.assertEqual(name, "DuckDuckGo")
        # Put Bing back for the remaining tests.
        self.ajs_ok(
            """
            const { SearchService } = ChromeUtils.importESModule("moz-src:///toolkit/components/search/SearchService.sys.mjs");
            let e = SearchService.getEngineByName("Bing");
            await SearchService.setDefault(e, SearchService.CHANGE_REASON.USER);
            """
        )

    # ---------- 4. VPN shield ----------

    def test_02_vpn_shield_states(self):
        self.marionette.set_pref("browser.ipProtection.enabled", True)
        Wait(self.marionette, timeout=20).until(
            lambda m: m.execute_script(
                "return !!document.getElementById('ipprotection-button')"
            )
        )
        result = self.ajs_ok(
            """
            const { IPProtectionToolbarButton } = ChromeUtils.importESModule(
              "moz-src:///browser/components/ipprotection/IPProtectionToolbarButton.sys.mjs");
            let node = document.getElementById("ipprotection-button");
            let helper = new IPProtectionToolbarButton(window, "ipprotection-button");
            let out = {};
            let states = {
              disconnected: {},
              connecting: { isConnecting: true },
              connected: { isActive: true, isProxyActive: true },
              error: { isError: true },
              notSetUp: { isServiceReady: false },
            };
            for (let [name, s] of Object.entries(states)) {
              helper.updateIconStatus(node, { isServiceReady: true, ...s });
              await document.l10n.translateElements([node]);
              let rect = node.querySelector(".toolbarbutton-icon").getBoundingClientRect();
              out[name] = {
                classes: [...node.classList].filter(c => c.startsWith("ipprotection-")),
                tooltip: node.getAttribute("tooltiptext"),
                label: node.getAttribute("label"),
                iconWidth: Math.round(rect.width),
                iconHeight: Math.round(rect.height),
              };
            }
            helper.uninit();
            return out;
            """
        )
        self.assertEqual(result["connected"]["tooltip"], "VPN: Connected")
        self.assertEqual(result["disconnected"]["tooltip"], "VPN: Disconnected")
        self.assertEqual(result["connecting"]["tooltip"], "VPN: Connecting…")
        self.assertIn("ipprotection-connecting", result["connecting"]["classes"])
        self.assertIn("ipprotection-on", result["connected"]["classes"])
        self.assertEqual(result["notSetUp"]["tooltip"], "VPN: Not set up")
        for state in result.values():
            # The accessible name (label) carries the same status text.
            self.assertEqual(state["label"], state["tooltip"])
            # Compact: a square toolbar icon, not the old 48px-wide wordmark.
            self.assertLessEqual(state["iconWidth"], 32)
        print(f"VPN states: {result}")

        # Accessible name exposed to assistive technology.
        acc_name = self.ajs_ok(
            """
            let svc = Cc["@mozilla.org/accessibilityService;1"]
              .getService(Ci.nsIAccessibilityService);
            let node = document.getElementById("ipprotection-button");
            for (let i = 0; i < 50; i++) {
              let acc = svc.getAccessibleFor(node);
              if (acc?.name) {
                return acc.name;
              }
              await new Promise(r => setTimeout(r, 100));
            }
            return null;
            """
        )
        self.assertTrue(acc_name and acc_name.startswith("VPN: "), acc_name)

        self.shot(
            "vpn-shield-toolbar",
            self.marionette.find_element(By.ID, "nav-bar"),
        )

        # Clicking still opens the VPN panel (existing behavior). Without a
        # configured VPN service the panel says so.
        self.marionette.set_pref("browser.ipProtection.guardian.endpoint", "")
        self.marionette.find_element(By.ID, "ipprotection-button").click()
        Wait(self.marionette, timeout=10).until(
            lambda m: m.execute_script(
                "return document.getElementById('PanelUI-ipprotection')?.closest('panel')?.state == 'open'"
            )
        )
        message = self.ajs_ok(
            """
            let content = document.querySelector("ipprotection-content");
            await content.updateComplete;
            let bar = content.shadowRoot.querySelector("#ipprotection-service-not-configured");
            await bar?.updateComplete;
            return bar ? [bar.heading, bar.message] : null;
            """
        )
        self.assertIsNotNone(message, "panel shows the not-configured status")
        self.assertIn("Not set up", message[0])
        self.shot("vpn-panel-not-configured")
        self.js(
            "document.getElementById('PanelUI-ipprotection').closest('panel').hidePopup()"
        )
        self.marionette.clear_pref("browser.ipProtection.guardian.endpoint")

    # ---------- 5. themes ----------

    def test_03_themes(self):
        themes = {
            "firefox-oled-black@mozilla.org": "rgb(0, 0, 0)",
            "firefox-midnight-blue@mozilla.org": "rgb(19, 34, 74)",
            "firefox-forest@mozilla.org": "rgb(29, 53, 39)",
            "firefox-pastel@mozilla.org": "rgb(251, 246, 255)",
        }
        # The themes are listed with preview images in about:addons > Themes.
        with self.marionette.using_context("content"):
            self.marionette.navigate("about:addons")
            self.marionette.execute_script("gViewController.loadView('list/theme')")
            Wait(self.marionette, timeout=15).until(
                lambda m: m.execute_script(
                    "return document.querySelectorAll('addon-card').length >= 6"
                )
            )
            listed = self.marionette.execute_script(
                """
                return Array.from(document.querySelectorAll("addon-card"), c => ({
                  id: c.addon.id,
                  preview: c.querySelector(".card-heading-image")?.src || "",
                }));
                """
            )
        by_id = {t["id"]: t["preview"] for t in listed}
        for theme_id in themes:
            self.assertIn(theme_id, by_id)
            self.assertTrue(by_id[theme_id].endswith("/preview.svg"), by_id[theme_id])
        self.shot("themes-about-addons")

        for theme_id, toolbar_color in themes.items():
            color = self.ajs_ok(
                """
                let addon = await AddonManager.getAddonByID(arguments[0]);
                await addon.enable();
                await new Promise(r => setTimeout(r, 300));
                return getComputedStyle(document.getElementById("nav-bar")).backgroundColor;
                """,
                [theme_id],
            )
            self.assertEqual(color, toolbar_color, theme_id)
            self.shot("theme-" + theme_id.split("@")[0].replace("firefox-", ""))

        # The selected theme persists across a restart.
        self.ajs_ok(
            "await (await AddonManager.getAddonByID('firefox-midnight-blue@mozilla.org')).enable();"
        )
        self.restart()
        active = self.ajs_ok(
            "return (await AddonManager.getAddonsByTypes(['theme'])).find(a => a.isActive).id;"
        )
        self.assertEqual(active, "firefox-midnight-blue@mozilla.org")
        self.ajs_ok(
            "await (await AddonManager.getAddonByID('default-theme@mozilla.org')).enable();"
        )

    # ---------- 6. tab rename / icon ----------

    def test_04_tab_rename_and_icon(self):
        url = self.marionette.absolute_url("test.html")
        self.marionette.set_pref("browser.startup.page", 3)  # restore session
        self.ajs_ok(
            """

            const TestUtils_waitLoaded = async tab => {
              for (let i = 0; i < 200; i++) {
                if (!tab.hasAttribute("busy") &&
                    tab.linkedBrowser.currentURI.spec != "about:blank") {
                  return;
                }
                await new Promise(r => setTimeout(r, 100));
              }
              throw new Error("tab did not load");
            };
            for (let i = 0; i < 2; i++) {
              let tab = gBrowser.addTab(arguments[0], {
                triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
              });
              await TestUtils_waitLoaded(tab);
            }
            await new Promise(r => setTimeout(r, 500));
            """,
            [url],
        )
        tabs = self.js("return gBrowser.visibleTabs.length")
        first, second = tabs - 2, tabs - 1
        original = self.js("return gBrowser.visibleTabs[arguments[0]].label", [first])

        # Rename the first tab through the right-click menu.
        self.open_tab_context_menu(first)
        self.shot("tab-context-menu")
        self.activate_menuitem("context_renameTab")
        self.answer_window_prompt("Work inbox")
        Wait(self.marionette, timeout=5).until(
            lambda m: m.execute_script(
                "return gBrowser.visibleTabs[arguments[0]].label", script_args=[first]
            )
            == "Work inbox"
        )
        # Pick a built-in icon for it.
        self.open_tab_context_menu(first)
        self.activate_menuitem("context_tabIcon_star", "context_changeTabIcon")
        Wait(self.marionette, timeout=10).until(
            lambda m: m.execute_script(
                "return gBrowser.visibleTabs[arguments[0]].hasAttribute('customicon')",
                script_args=[first],
            )
        )

        # Give the second tab (same site) a different name and icon.
        self.open_tab_context_menu(second)
        self.activate_menuitem("context_renameTab")
        self.answer_window_prompt("Personal")
        self.open_tab_context_menu(second)
        self.activate_menuitem("context_tabIcon_heart", "context_changeTabIcon")
        Wait(self.marionette, timeout=10).until(
            lambda m: m.execute_script(
                "return gBrowser.visibleTabs[arguments[0]].hasAttribute('customicon')",
                script_args=[second],
            )
        )

        # An uploaded image goes through the same conversion the file picker
        # result does (the native macOS file dialog cannot be automated).
        png = self.marionette.absolute_url("black.png")
        uploaded = self.ajs_ok(
            """
            let resp = await fetch(arguments[0]);
            let bytes = new Uint8Array(await resp.arrayBuffer());
            let path = PathUtils.join(PathUtils.tempDir, "tab-icon-test.png");
            await IOUtils.write(path, bytes);
            let file = new FileUtils.File(path);
            return TabContextMenu.imageFileToTabIcon(file);
            """,
            [png],
        )
        self.assertTrue(uploaded.startswith("data:image/png;base64,"))

        def tab_state():
            return self.js(
                """
                return gBrowser.visibleTabs.slice(-2).map(t => ({
                  label: t.label,
                  image: t.getAttribute("image") || "",
                  customLabel: t.hasAttribute("customlabel"),
                  customIcon: t.hasAttribute("customicon"),
                }));
                """
            )

        state = tab_state()
        self.assertEqual(state[0]["label"], "Work inbox")
        self.assertEqual(state[1]["label"], "Personal")
        self.assertNotEqual(state[0]["image"], state[1]["image"])
        self.assertTrue(state[0]["image"].startswith("data:image/svg+xml"))
        self.shot("tabs-customized", self.marionette.find_element(By.ID, "TabsToolbar"))

        # Survives reloads.
        self.ajs_ok(
            """

            const TestUtils_waitLoaded = async tab => {
              for (let i = 0; i < 200; i++) {
                if (!tab.hasAttribute("busy") &&
                    tab.linkedBrowser.currentURI.spec != "about:blank") {
                  return;
                }
                await new Promise(r => setTimeout(r, 100));
              }
              throw new Error("tab did not load");
            };
            for (let tab of gBrowser.visibleTabs.slice(-2)) {
              gBrowser.reloadTab(tab);
              await new Promise(r => setTimeout(r, 200));
              await TestUtils_waitLoaded(tab);
            }
            await new Promise(r => setTimeout(r, 500));
            """
        )
        after_reload = tab_state()
        self.assertEqual(after_reload, state)

        # Survives closing and reopening (undo close tab).
        self.ajs_ok(
            """
            let tab = gBrowser.visibleTabs.at(-1);
            let closed = new Promise(r => tab.addEventListener("TabClose", r, { once: true }));
            gBrowser.removeTab(tab, { animate: false });
            await closed;
            await new Promise(r => setTimeout(r, 300));
            SessionStore.undoCloseTab(window, 0);
            await new Promise(r => setTimeout(r, 1000));
            """
        )
        self.assertEqual(tab_state(), state)

        # Survives a full browser restart with session restore.
        self.restart()
        Wait(self.marionette, timeout=20).until(
            lambda m: m.execute_script(
                "return gBrowser.visibleTabs.some(t => t.label == 'Personal')"
            )
        )
        restored = tab_state()
        self.assertEqual(restored[0]["label"], "Work inbox")
        self.assertEqual(restored[1]["label"], "Personal")
        self.assertEqual(restored[0]["image"], state[0]["image"])
        self.assertEqual(restored[1]["image"], state[1]["image"])
        self.shot("tabs-after-restart", self.marionette.find_element(By.ID, "TabsToolbar"))

        # Separate resets for the title and the icon.
        last = self.js("return gBrowser.visibleTabs.length") - 1
        self.open_tab_context_menu(last)
        self.activate_menuitem("context_resetTabTitle")
        Wait(self.marionette, timeout=5).until(
            lambda m: m.execute_script("return gBrowser.visibleTabs.at(-1).label")
            == original
        )
        self.assertTrue(tab_state()[1]["customIcon"], "icon kept when title is reset")
        self.open_tab_context_menu(last)
        self.activate_menuitem("context_resetTabIcon", "context_changeTabIcon")
        Wait(self.marionette, timeout=5).until(
            lambda m: not m.execute_script(
                "return gBrowser.visibleTabs.at(-1).hasAttribute('customicon')"
            )
        )
        self.assertNotEqual(tab_state()[1]["image"], state[1]["image"])

        self.marionette.clear_pref("browser.startup.page")

    # ---------- 2. Chrome extensions ----------

    def _accept_install_prompt(self):
        """Screenshots and accepts the standard add-on permission prompt."""
        Wait(self.marionette, timeout=60).until(
            lambda m: m.execute_script(
                "return PopupNotifications.panel.state == 'open' &&"
                " !!PopupNotifications.panel.querySelector('#addon-webext-permissions-notification')"
            )
        )
        perms = self.js(
            """
            let n = PopupNotifications.panel.querySelector("#addon-webext-permissions-notification");
            return [n.querySelector(".popup-notification-description")?.textContent,
                    Array.from(n.querySelectorAll("li"), li => li.textContent.trim())];
            """
        )
        print(f"Permission prompt: {perms}")
        self.shot("chrome-ext-permission-prompt")
        self.js(
            "PopupNotifications.panel.querySelector('#addon-webext-permissions-notification')"
            ".button.click()"
        )
        return perms

    def _blocked(self, url):
        """Whether a no-cors request to url is blocked from a web page."""
        with self.marionette.using_context("content"):
            self.marionette.navigate("https://example.com/")
            self.marionette.timeout.script = 30
            return self.marionette.execute_async_script(
                """
                let resolve = arguments[arguments.length - 1];
                fetch(arguments[0], { mode: "no-cors", cache: "no-store" })
                  .then(() => resolve(false), () => resolve(true));
                """,
                script_args=[url],
            )

    @unittest.skipUnless(CRX_PATH and NETWORK, "needs MODS_CRX and MODS_NETWORK=1")
    def test_05_chrome_extension_from_file_restart_and_remove(self):
        ad_url = "https://static.hotjar.com/c/hotjar-1.js?sv=6"
        self.assertFalse(self._blocked(ad_url), "not blocked before install")

        with self.marionette.using_context("content"):
            self.marionette.navigate("about:addons")
        self.ajs(
            """
            const { ChromeExtensionImporter } = ChromeUtils.importESModule(
              "resource://gre/modules/addons/ChromeExtensionImporter.sys.mjs");
            let file = new FileUtils.File(arguments[0]);
            await ChromeExtensionImporter.installCrxFile(file, {
              browser: gBrowser.selectedBrowser,
              installingURI: gBrowser.selectedBrowser.currentURI,
            });
            """,
            [CRX_PATH],
        )
        self._accept_install_prompt()
        addon_id = UBOL_ID + "@chrome-extension"
        Wait(self.marionette, timeout=60).until(
            lambda m: m.execute_async_script(
                """
                let resolve = arguments[arguments.length - 1];
                AddonManager.getAddonByID(arguments[0]).then(a => resolve(!!a?.isActive));
                """,
                script_args=[addon_id],
            )
        )
        info = self.ajs_ok(
            """
            let a = await AddonManager.getAddonByID(arguments[0]);
            return { name: a.name, version: a.version, signedState: a.signedState,
                     appDisabled: a.appDisabled, isActive: a.isActive };
            """,
            [addon_id],
        )
        print(f"Installed: {info}")
        self.assertTrue(info["isActive"])
        self.assertEqual(info["signedState"], 2)  # accepted via verified CRX
        # Give the extension's rulesets a moment to register.
        Wait(self.marionette, timeout=30, interval=1).until(
            lambda _: self._blocked(ad_url)
        )

        # Still installed and working after restarting the browser.
        self.restart()
        info = self.ajs_ok(
            "let a = await AddonManager.getAddonByID(arguments[0]);"
            "return a && { isActive: a.isActive, appDisabled: a.appDisabled };",
            [addon_id],
        )
        self.assertEqual(info, {"isActive": True, "appDisabled": False})
        Wait(self.marionette, timeout=30, interval=1).until(
            lambda _: self._blocked(ad_url)
        )
        with self.marionette.using_context("content"):
            self.marionette.navigate("about:addons")
            self.marionette.execute_script("gViewController.loadView('list/extension')")
        self.shot("chrome-ext-about-addons")

        # Removal.
        self.ajs_ok(
            "await (await AddonManager.getAddonByID(arguments[0])).uninstall();",
            [addon_id],
        )
        self.assertIsNone(
            self.ajs_ok("return await AddonManager.getAddonByID(arguments[0]);", [addon_id])
        )
        self.assertFalse(self._blocked(ad_url), "not blocked after removal")

    @unittest.skipUnless(NETWORK, "needs MODS_NETWORK=1")
    def test_06_chrome_web_store_direct_install(self):
        # Visiting the store page offers the install bar.
        with self.marionette.using_context("content"):
            self.marionette.navigate(
                f"https://chromewebstore.google.com/detail/dark-reader/{DARK_READER_ID}"
            )
        Wait(self.marionette, timeout=20).until(
            lambda m: m.execute_script(
                "return !!gBrowser.getNotificationBox(gBrowser.selectedBrowser)"
                ".getNotificationWithValue('chrome-web-store-install')"
            )
        )
        self.shot("cws-install-bar")
        self.js(
            """
            let n = gBrowser.getNotificationBox(gBrowser.selectedBrowser)
              .getNotificationWithValue('chrome-web-store-install');
            n.buttonContainer.querySelector(".notification-button").click();
            """
        )
        self._accept_install_prompt()
        addon_id = DARK_READER_ID + "@chrome-extension"
        Wait(self.marionette, timeout=60).until(
            lambda m: m.execute_async_script(
                """
                let resolve = arguments[arguments.length - 1];
                AddonManager.getAddonByID(arguments[0]).then(a => resolve(!!a?.isActive));
                """,
                script_args=[addon_id],
            )
        )
        # Whether the page gets restyled depends on Dark Reader's own startup
        # timing, so it is recorded rather than asserted.
        print(f"Dark Reader restyled page: {self._dark_reader_applied()}")
        self.shot("cws-dark-reader-installed")

        self.restart()
        info = self.ajs_ok(
            "let a = await AddonManager.getAddonByID(arguments[0]);"
            "return a && { isActive: a.isActive, appDisabled: a.appDisabled, signedState: a.signedState };",
            [addon_id],
        )
        self.assertEqual(info, {"isActive": True, "appDisabled": False, "signedState": 2})
        print(f"Dark Reader restyled page after restart: {self._dark_reader_applied()}")
        self.ajs_ok(
            "await (await AddonManager.getAddonByID(arguments[0])).uninstall();",
            [addon_id],
        )

    def _dark_reader_applied(self):
        with self.marionette.using_context("content"):
            self.marionette.navigate("https://example.com/")
            try:
                Wait(self.marionette, timeout=10).until(
                    lambda m: m.execute_script(
                        "return !!document.querySelector('style.darkreader')"
                    )
                )
                return True
            except Exception:
                return False

    def test_07_unsigned_xpi_still_rejected(self):
        """Mozilla signing is still enforced for ordinary add-ons."""
        result = self.ajs_ok(
            """
            let manifest = JSON.stringify({
              manifest_version: 2, name: "Unsigned", version: "1.0",
              browser_specific_settings: { gecko: { id: "unsigned@test" } },
            });
            let xpi = new FileUtils.File(PathUtils.join(PathUtils.tempDir, "unsigned.xpi"));
            xpi.createUnique(Ci.nsIFile.NORMAL_FILE_TYPE, 0o644);
            let zipW = Cc["@mozilla.org/zipwriter;1"].createInstance(Ci.nsIZipWriter);
            zipW.open(xpi, 0x02 | 0x08 | 0x20);
            let data = new TextEncoder().encode(manifest).buffer;
            let stream = Cc["@mozilla.org/io/arraybuffer-input-stream;1"]
              .createInstance(Ci.nsIArrayBufferInputStream);
            stream.setData(data, 0, data.byteLength);
            zipW.addEntryStream("manifest.json", Date.now() * 1000, 0, stream, false);
            zipW.close();
            let install = await AddonManager.getInstallForFile(xpi);
            return { state: install.state, error: install.error,
                     required: AddonManager.ERROR_SIGNEDSTATE_REQUIRED };
            """
        )
        self.assertEqual(result["error"], result["required"], result)
