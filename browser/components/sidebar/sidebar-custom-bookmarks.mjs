/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const { topChromeWindow } = window.browsingContext;
const controller = topChromeWindow.SidebarController;
const bookmarkId = new URLSearchParams(location.search).get("id");

function openBookmark(bookmark) {
  const browser = document.createXULElement("browser");
  browser.setAttribute("type", "content");
  browser.setAttribute("remote", "true");
  browser.setAttribute("maychangeremoteness", "true");
  browser.setAttribute("nodefaultsrc", "true");
  browser.setAttribute("disableglobalhistory", "true");
  browser.setAttribute("disablefullscreen", "true");
  document.body.appendChild(browser);
  browser.fixupAndLoadURIString(bookmark.url, {
    triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({}),
  });
}

function showManager() {
  const form = document.querySelector("form");
  const address = form.elements.address;
  const name = form.elements.namedItem("name");
  const error = document.getElementById("invalid-address");
  const list = document.querySelector("ul");
  const currentPage = topChromeWindow.gBrowser.selectedBrowser;
  const currentURL = controller.normalizeSidebarBookmarkURL(
    currentPage.currentURI.spec
  );

  if (currentURL) {
    address.value = currentURL;
    name.value = currentPage.contentTitle?.slice(0, name.maxLength) ?? "";
  }

  function renderBookmarks() {
    list.replaceChildren();
    for (const { id, title } of controller.sidebarBookmarks) {
      const item = list.appendChild(document.createElement("li"));
      const open = item.appendChild(document.createElement("button"));
      open.textContent = open.title = title;
      open.addEventListener("click", () =>
        controller.show(controller.getSidebarBookmarkView(id))
      );
      const remove = item.appendChild(document.createElement("button"));
      document.l10n.setAttributes(remove, "sidebar-custom-bookmarks-remove", {
        title,
      });
      remove.addEventListener("click", () => {
        controller.removeSidebarBookmark(id);
        address.focus();
      });
    }
  }

  form.addEventListener("submit", event => {
    event.preventDefault();
    const url = controller.normalizeSidebarBookmarkURL(address.value);
    error.hidden = !!url;
    if (!url) {
      address.focus();
      return;
    }
    controller.addSidebarBookmark(name.value, url);
    address.value = name.value = "";
    address.focus();
  });

  address.addEventListener("input", () => {
    error.hidden = true;
  });
  topChromeWindow.addEventListener("SidebarItemChanged", renderBookmarks);
  window.addEventListener(
    "unload",
    () =>
      topChromeWindow.removeEventListener("SidebarItemChanged", renderBookmarks),
    { once: true }
  );
  renderBookmarks();
  document.querySelector("main").hidden = false;
}

if (controller.sidebarBookmarksAvailable) {
  if (bookmarkId) {
    const bookmark = controller.sidebarBookmarks.find(
      ({ id }) => id === bookmarkId
    );
    if (bookmark) {
      window.addEventListener("load", () => openBookmark(bookmark), {
        once: true,
      });
    }
  } else {
    showManager();
  }
}
