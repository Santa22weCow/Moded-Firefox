/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

add_task(async function sidebar_bookmark_opens_beside_the_active_tab() {
  await SpecialPowers.pushPrefEnv({
    set: [
      ["sidebar.customBookmarks", "[]"],
      ["sidebar.animation.enabled", false],
      ["sidebar.visibility", "always-show"],
    ],
  });
  registerCleanupFunction(() => SidebarController.hide());
  await SidebarController.promiseInitialized;
  await SidebarController.waitUntilStable();

  const manager = "viewSidebarBookmarksManager";
  const url = "https://example.com/";
  const activeTab = gBrowser.selectedTab;
  const tabCount = gBrowser.tabs.length;

  Assert.equal(
    SidebarController.normalizeSidebarBookmarkURL("javascript:alert(1)"),
    null,
    "Only web addresses can be saved"
  );

  await SidebarController.show(manager);
  const form = SidebarController.browser.contentDocument.querySelector("form");
  form.elements.address.value = url;
  form.elements.namedItem("name").value = "Example";
  form.requestSubmit();

  const [bookmark] = SidebarController.sidebarBookmarks;
  Assert.equal(bookmark.title, "Example", "The name is stored");
  Assert.equal(bookmark.url, url, "The address is stored");
  const view = SidebarController.getSidebarBookmarkView(bookmark.id);

  await TestUtils.waitForCondition(
    () =>
      SidebarController.sidebarMain.shadowRoot.querySelector(`[view="${view}"]`),
    "Wait for the bookmark button to render"
  );
  Assert.ok(
    SidebarController.sidebarMain.shadowRoot.querySelector(`[view="${view}"]`),
    "The bookmark has its own launcher button"
  );

  SidebarController.hide();
  await SidebarController.waitUntilStable();
  const fullWidth = activeTab.linkedBrowser.getBoundingClientRect().width;

  for (let attempt = 0; attempt < 2; attempt++) {
    await SidebarController.toggle(view);
    await SidebarController.waitUntilStable();
    const embedded =
      SidebarController.browser.contentDocument.querySelector("browser");
    Assert.ok(embedded?.isRemoteBrowser, "The website has a remote browser");
    await TestUtils.waitForCondition(
      () => embedded.currentURI?.spec === url,
      "The saved website loads in the panel"
    );
    Assert.equal(gBrowser.selectedTab, activeTab, "The selected tab stays open");
    Assert.equal(gBrowser.tabs.length, tabCount, "No extra tab was opened");
    Assert.less(
      activeTab.linkedBrowser.getBoundingClientRect().width,
      fullWidth,
      "The open page gives the sidebar room"
    );

    await SidebarController.toggle(view);
    await SidebarController.waitUntilStable();
    Assert.ok(!SidebarController.isOpen, "Clicking again closes the panel");
  }

  await SidebarController.show(manager);
  SidebarController.browser.contentDocument
    .querySelector("li button:last-child")
    .click();
  Assert.equal(SidebarController.sidebarBookmarks.length, 0, "Bookmark removed");
  Assert.ok(!SidebarController.sidebars.has(view), "Launcher entry removed");
});
